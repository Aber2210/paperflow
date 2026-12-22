// 解析线程池（单 worker，惰性启动）：主线程只传数据并 await 结果；空闲时 unref 不阻止进程退出。
// 线程启动失败或异常退出时自动回退到主线程同实现（仍保证功能可用）。
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./parse-worker.mjs', import.meta.url);
let worker = null;
let seq = 0;
const pending = new Map();

function settleAll(err) {
  for (const p of pending.values()) p.reject(err);
  pending.clear();
}
function ensureWorker() {
  if (worker) return worker;
  const w = new Worker(WORKER_URL);
  w.unref();   // 空闲时不阻止进程退出；有任务时 ref() 保持存活
  w.on('message', (m) => {
    const p = pending.get(m.id);
    if (!p) return;
    pending.delete(m.id);
    if (m.error) p.reject(Object.assign(new Error(m.error), { parseStack: m.stack }));
    else p.resolve(m.result);
    if (!pending.size) { try { w.unref(); } catch {} }
  });
  w.on('error', (e) => { if (worker === w) worker = null; settleAll(e); });
  w.on('exit', (code) => { if (worker === w) worker = null; if (code !== 0) settleAll(new Error(`解析线程异常退出（code ${code}）`)); });
  worker = w;
  return w;
}

function toTransferable(buf) {
  // 复制成独立 ArrayBuffer 并转移所有权（避免结构化克隆再复制一次；Buffer 可能来自共享池）
  const out = new Uint8Array(buf.length);
  out.set(buf);
  return out;
}

// 主线程回退实现（仅在 worker 无法启动/崩溃时使用）
async function fallback(op, payload) {
  if (op === 'pdf') { const { extractPdf } = await import('./pdf.mjs'); return extractPdf(payload.buf); }
  if (op === 'tex') { const { unpackSource, texToDocument } = await import('./tex.mjs'); const fn = payload.filename || 'src'; return texToDocument(unpackSource(payload.buf, fn).files, fn); }
  if (op === 'plain') { const { plainToDocument } = await import('./plain.mjs'); return plainToDocument(payload.text, payload.opts || {}); }
  if (op === 'upload-tex') {
    const { unpackSource, texToDocument } = await import('./tex.mjs');
    const fn = payload.filename || ''; const un = unpackSource(payload.buf, fn); const doc = texToDocument(un.files, fn);
    const main = un.files[doc.meta?.mainFile] || new Uint8Array();
    return { doc, mainRaw: Buffer.from(main).subarray(0, 3000).toString('latin1'), fileCount: Object.keys(un.files).length };
  }
  throw new Error('未知解析操作：' + op);
}

export function parseInWorker(op, payload, { buf } = {}) {
  let transfer = [];
  let msgPayload = payload;
  if (buf !== undefined) {
    const u8 = toTransferable(buf);
    msgPayload = { ...payload, buf: u8 };
    transfer = [u8.buffer];
  }
  return new Promise((resolve, reject) => {
    let w;
    try { w = ensureWorker(); } catch (e) { return fallback(op, buf !== undefined ? { ...payload, buf } : payload).then(resolve, reject); }
    const id = ++seq; pending.set(id, { resolve, reject });
    try { w.ref(); w.postMessage({ id, op, payload: msgPayload }, transfer); }
    catch (e) {
      pending.delete(id);
      if (!pending.size) { try { w.unref(); } catch {} }
      reject(e);
    }
  });
}

// 常用封装
export const parsePdfInWorker = (buf) => parseInWorker('pdf', {}, { buf });
export const parseTexInWorker = (buf, filename = 'src') => parseInWorker('tex', { filename }, { buf });
export const parsePlainInWorker = (text, opts = {}) => parseInWorker('plain', { text, opts });
export const parseUploadTexInWorker = (buf, filename = '') => parseInWorker('upload-tex', { filename }, { buf });
