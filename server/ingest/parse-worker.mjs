// 解析 worker：PDF 全文（pdf.js）与 TeX/纯文本解析放到独立线程，避免阻塞主服务事件循环（R8-P1-06 / P3 TeX）。
import { parentPort } from 'node:worker_threads';
import { extractPdf } from './pdf.mjs';
import { unpackSource, texToDocument } from './tex.mjs';
import { plainToDocument } from './plain.mjs';

const view = (u8) => Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);

parentPort.on('message', async ({ id, op, payload }) => {
  try {
    let result;
    if (op === 'pdf') {
      result = await extractPdf(view(payload.buf));
    } else if (op === 'tex') {
      const filename = payload.filename || 'src';
      result = texToDocument(unpackSource(view(payload.buf), filename).files, filename);
    } else if (op === 'plain') {
      result = plainToDocument(payload.text, payload.opts || {});
    } else if (op === 'upload-tex') {
      const filename = payload.filename || '';
      const un = unpackSource(view(payload.buf), filename);
      const doc = texToDocument(un.files, filename);
      const main = un.files[doc.meta?.mainFile] || new Uint8Array();
      result = { doc, mainRaw: Buffer.from(main).subarray(0, 3000).toString('latin1'), fileCount: Object.keys(un.files).length };
    } else {
      throw new Error('未知解析操作：' + op);
    }
    parentPort.postMessage({ id, result });
  } catch (e) {
    parentPort.postMessage({ id, error: e?.message || String(e), stack: e?.stack || '' });
  }
});
