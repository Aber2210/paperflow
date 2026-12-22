// MathUniverse 后台同步 worker：把 build/render/写盘（大库首次可达数十秒）移出主线程事件循环。
// 由 mathuniverse.scheduleMathSync 在数据变化后去抖触发；手动同步接口仍走主线程同步实现并返回结果。
import { parentPort, workerData } from 'node:worker_threads';
import { syncMathUniverse } from './mathuniverse.mjs';

try {
  const result = syncMathUniverse({ manual: false, force: false, ...(workerData || {}) });
  parentPort.postMessage({ ok: true, result });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e?.message || String(e) });
}
