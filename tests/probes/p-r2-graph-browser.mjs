// R2-2/R2-3 复验：图谱前端重绘调度（P0-1：sim.stop + 预热 + 单帧绘制）与离屏静态层缓存（P1）
// 在隔离数据目录生成合成图谱（~380 节点 / ~6000 边），启动真实服务 + 无头 Edge CDP，测量：
//   - 首帧时间 / 长任务 / 主画布 clearRect 次数（对应 drawFrame 次数）/ 离屏重建次数
//   - 悬停聚焦：只增加主画布重绘，离屏缓存 0 重建
//   - 滚轮缩放：视图变化触发离屏重建
//   - 二次打开（reload）：命中 sessionStorage 布局缓存（0 tick 预热）
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'graph') : path.join(os.tmpdir(), 'paperflow-probes', 'graph-' + process.pid);
const DATA = path.join(WORK, 'data-graph');
const TMP = path.join(WORK, 'tmp-graph');
const PORT = 39221;
const BASE = `http://127.0.0.1:${PORT}`;
function findBrowser() {
  const cands = [process.env.PF_BROWSER,
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable', '/opt/google/chrome/chrome',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'].filter(Boolean);
  for (const c of cands) if (fs.existsSync(c)) return c;
  throw new Error('找不到 Chromium/Edge 浏览器，可用环境变量 PF_BROWSER 指定可执行文件路径');
}
const EDGE = findBrowser();
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

fs.rmSync(DATA, { recursive: true, force: true });
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

// 1) 生成合成数据（不触碰真实 data/）
process.env.PAPERFLOW_DATA = DATA;
process.env.PAPERFLOW_TMP = TMP;
const { db, q, q1, run } = await import('../../server/db.mjs');
const N = 380, TAGS = 48;
const now = new Date().toISOString();
txSeed();
function txSeed() {
  db.exec('BEGIN');
  for (let i = 0; i < N; i++) {
    const tags = [`t${i % TAGS}`, `t${(i * 3 + 7) % TAGS}`];
    const imp = 1 + (i % 3);
    const lab = ['openai', 'anthropic', 'google', ''][i % 4] || null;
    run(`INSERT INTO papers(id,source,title,title_zh,authors,year,lab,field,tags,status,importance,reading,published_date,created_at,updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      'p' + i, i % 5 === 0 ? 'tracker' : 'manual', `Paper ${i}`, null, '[]', 2025 - (i % 3),
      lab, ['agent', 'math', 'vision'][i % 3], JSON.stringify(tags), 'new', imp, JSON.stringify({ importance: imp, one_line: 'x' }),
      `2025-${String(1 + (i % 12)).padStart(2, '0')}-${String(1 + (i % 27)).padStart(2, '0')}`, now, now);
  }
  for (let i = 0; i < N; i++) {
    // 语义/相关边：每节点 4 条（含反向去重由 (a,b,kind) 主键负责），权重 0.3–0.95
    for (let k = 1; k <= 4; k++) {
      const j = (i + k * 7 + (i % 5)) % N;
      if (j === i) continue;
      const [a, b] = i < j ? [i, j] : [j, i];
      const kind = k === 4 ? 'related' : 'semantic';
      run('INSERT OR IGNORE INTO paper_edges(a,b,kind,weight) VALUES(?,?,?,?)', 'p' + a, 'p' + b, kind, +(0.3 + 0.65 * ((i * 31 + k * 17) % 100) / 100).toFixed(2));
    }
  }
  db.exec('COMMIT');
  const np = q1('SELECT COUNT(*) c FROM papers').c;
  const ne = q1('SELECT COUNT(*) c FROM paper_edges').c;
  db.close();
  fs.writeFileSync(path.join(WORK, 'graph-seed.json'), JSON.stringify({ papers: np, paper_edges: ne }));
}

// 2) 启动真实服务（隔离数据目录）
const srv = spawn(process.execPath, ['--no-warnings', 'server/index.mjs'], {
  cwd: REPO, env: { ...process.env, PAPERFLOW_DATA: DATA, PAPERFLOW_TMP: TMP, PORT: String(PORT) }, stdio: ['ignore', 'pipe', 'pipe'],
});
let srvOut = ''; srv.stdout.on('data', d => { srvOut += d; }); srv.stderr.on('data', d => { srvOut += d; });
const out = { generated_at: new Date().toISOString(), seed: { papers: N, tags: TAGS }, errors: [] };
let edge = null, ws = null;
const cleanup = () => { try { ws?.close(); } catch {} try { edge?.kill(); } catch {} try { srv.kill(); } catch {} };
process.on('uncaughtException', e => { cleanup(); console.error(e); process.exit(2); });

try {
  let up = false;
  for (let i = 0; i < 80; i++) { try { const r = await fetch(BASE + '/api/health'); if (r.ok) { up = true; break; } } catch {} await sleep(250); }
  if (!up) throw new Error('server not up: ' + srvOut.slice(0, 400));
  // 接口本身：默认 topk=4 瘦身 + 10s 缓存（X-Graph-Cache: miss → hit）+ topk=0 全量对比
  const api = [];
  for (const qs2 of ['', '', '&topk=0', '&topk=0']) {
    const t = Date.now(); const r = await fetch(BASE + '/api/graph?limit=600' + qs2); const txt = await r.text(); const ms = Date.now() - t;
    const j = JSON.parse(txt);
    api.push({ query: qs2 || '(default)', ms, bytes: Buffer.byteLength(txt), nodes: j.nodes.length, edges: j.edges.length, edgesTotal: j.edgesTotal, topk: j.topk, cache: r.headers.get('x-graph-cache') });
  }
  out.api = api;

  // 3) 无头 Edge CDP
  const profile = path.join(TMP, 'edge-profile');
  const dbgPort = 39290 + Math.floor(Math.random() * 9);
  let edgeErr = '';
  edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${dbgPort}`, `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check', '--no-sandbox', '--disable-dev-shm-usage', '--disable-extensions', '--disable-gpu', '--window-size=1440,900', 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
  edge.stderr.on('data', d => { edgeErr = (edgeErr + d).slice(-4000); });
  let wsUrl;
  // CI 偶发浏览器冷启动慢/提前退出：等待上限放宽到 60s，失败时带 exitCode 与 stderr 便于定位
  for (let i = 0; i < 120; i++) {
    if (edge.exitCode !== null) break;
    try {
      const list = await (await fetch(`http://127.0.0.1:${dbgPort}/json/list`)).json();
      wsUrl = list.find(t => t.type === 'page')?.webSocketDebuggerUrl; if (wsUrl) break;
    } catch {}
    await sleep(500);
  }
  if (!wsUrl) throw new Error(`edge CDP unavailable (exit=${edge.exitCode}, browser=${EDGE}, stderr=${edgeErr.replace(/\s+/g, ' ').slice(-600)})`);
  ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener('open', r));
  let seq = 0; const pending = new Map(); const pageErrors = [];
  ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else if (m.method === 'Runtime.exceptionThrown') pageErrors.push(String(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 500)); });
  const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; const t = setTimeout(() => { pending.delete(id); rej(new Error(method + ' timeout')); }, 20000); pending.set(id, m => { clearTimeout(t); m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m); }); ws.send(JSON.stringify({ id, method, params })); });
  const evaluate = async (expression) => { const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }); return r.result?.result?.value; };
  await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable');
  await send('Emulation.setDeviceMetricsOverride', { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    const pf = window.__pf = { mainClears: 0, offClears: 0, mainStrokes: 0, offStrokes: 0, longtasks: [], firstGnode: 0, firstPainted: 0 };
    const isMain = (c) => !!(c && /(^|\\s)gcanvas(\\s|$)/.test(c.className || ''));
    const cr = CanvasRenderingContext2D.prototype.clearRect;
    CanvasRenderingContext2D.prototype.clearRect = function (...a) { if (isMain(this.canvas)) pf.mainClears++; else pf.offClears++; return cr.apply(this, a); };
    const st = CanvasRenderingContext2D.prototype.stroke;
    CanvasRenderingContext2D.prototype.stroke = function (...a) { if (isMain(this.canvas)) pf.mainStrokes++; else pf.offStrokes++; return st.apply(this, a); };
    try { new PerformanceObserver((l) => { for (const e of l.getEntries()) pf.longtasks.push(Math.round(e.duration)); }).observe({ entryTypes: ['longtask'] }); } catch {}
    const tick = () => {
      if (!pf.firstGnode && document.querySelector('.gnode')) pf.firstGnode = Math.round(performance.now());
      if (!pf.firstPainted) { const n = document.querySelector('.gnode'); if (n && !/-9999px/.test(n.style.transform || '')) pf.firstPainted = Math.round(performance.now()); }
      if (!pf.firstGnode || !pf.firstPainted) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })();` });

  const snapshot = async () => JSON.parse(await evaluate(`JSON.stringify({
    firstGnode: __pf.firstGnode, firstPainted: __pf.firstPainted,
    mainClears: __pf.mainClears, offClears: __pf.offClears, mainStrokes: __pf.mainStrokes, offStrokes: __pf.offStrokes,
    longtasks: __pf.longtasks, maxLong: Math.max(0, ...__pf.longtasks),
    longtaskOver80: __pf.longtasks.filter(d => d > 80).length,
    gnodes: document.querySelectorAll('.gnode').length,
    graphRes: performance.getEntriesByType('resource').filter(r => r.name.includes('/api/graph')).map(r => ({ dur: Math.round(r.duration), size: r.encodedBodySize || r.transferSize || 0 })),
    graphChunks: performance.getEntriesByType('resource').filter(r => r.name.includes('/assets/Graph-') && r.name.endsWith('.js')).map(r => r.name.split('/').pop()),
    cacheKeys: Object.keys(sessionStorage).filter(k => k.startsWith('pf.graph.layout')),
    heading: document.querySelector('.page-h p')?.textContent || ''
  })`));

  // 首次打开
  await send('Page.navigate', { url: BASE + '/#/graph' });
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    await sleep(150);
    const st = await evaluate("!!(window.__pf && window.__pf.firstGnode)");
    if (st) break;
  }
  await sleep(2600);
  out.first = await snapshot();
  // 空闲观察：大图静止态不应有持续 rAF 重绘（idle 期间主画布 clear 次数增量为 0）
  await sleep(600);
  const idleSnap = await snapshot();
  out.idle = { mainDelta: idleSnap.mainClears - out.first.mainClears, offDelta: idleSnap.offClears - out.first.offClears };

  // 悬停聚焦：应只增加主画布重绘，不重建离屏静态层
  const before = await snapshot();
  await evaluate(`(() => { const el = document.querySelector('.gnode'); if (!el) return false; el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true })); return true; })()`);
  await sleep(500);
  const afterHover = await snapshot();
  out.hover = { before: { main: before.mainClears, off: before.offClears }, after: { main: afterHover.mainClears, off: afterHover.offClears }, mainDelta: afterHover.mainClears - before.mainClears, offDelta: afterHover.offClears - before.offClears };

  // 滚轮缩放：视图变化 → 离屏重建
  await evaluate(`(() => { const st = document.querySelector('.gstage'); if (!st) return false; st.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, clientX: 500, clientY: 350, bubbles: true, cancelable: true })); return true; })()`);
  await sleep(500);
  const afterZoom = await snapshot();
  out.zoom = { before: { main: afterHover.mainClears, off: afterHover.offClears }, after: { main: afterZoom.mainClears, off: afterZoom.offClears }, mainDelta: afterZoom.mainClears - afterHover.mainClears, offDelta: afterZoom.offClears - afterHover.offClears };

  // 二次打开（reload）：命中 sessionStorage 布局缓存（无 d3 预热长任务）
  await send('Page.reload', {});
  const dl2 = Date.now() + 15000;
  while (Date.now() < dl2) {
    await sleep(150);
    const st = await evaluate("!!(window.__pf && window.__pf.firstGnode)");
    if (st) break;
  }
  await sleep(2200);
  out.second = await snapshot();

  out.pageErrors = pageErrors;
  // P2 拆包静态核对：主包不含 d3-force，图谱页在独立 Graph-*.js chunk，index.html 只预载主包
  const distDir2 = path.join(REPO, 'web/dist/assets');
  const mainJsName = fs.readdirSync(distDir2).find(f => /^index-.*\.js$/.test(f));
  const graphChunkName = fs.readdirSync(distDir2).find(f => /^Graph-.*\.js$/.test(f));
  const mainJs = mainJsName ? fs.readFileSync(path.join(distDir2, mainJsName), 'utf8') : '';
  const graphJs = graphChunkName ? fs.readFileSync(path.join(distDir2, graphChunkName), 'utf8') : '';
  const indexHtml = fs.readFileSync(path.join(REPO, 'web/dist/index.html'), 'utf8');
  out.lazy = {
    mainJs: mainJsName, mainBytes: mainJs.length, mainHasD3: mainJs.includes('alphaDecay'),
    graphChunk: graphChunkName, graphBytes: graphJs.length, graphHasD3: graphJs.includes('alphaDecay'),
    htmlMentionsGraphChunk: /Graph-/.test(indexHtml), runtimeChunks: out.first.graphChunks || [],
  };
  const [a0, a1, a2, a3] = out.api;
  const okApi = a0.nodes === N && a0.topk === 4 && a0.cache === 'miss' && a1.cache === 'hit' && a2.cache === 'miss' && a3.cache === 'hit'
    && a0.edges > 0 && a0.edges < a2.edges && a0.bytes < a2.bytes * 0.75 && a0.edgesTotal === a2.edges;
  const okLazy = !!out.lazy.graphChunk && out.lazy.graphHasD3 && !out.lazy.mainHasD3 && !out.lazy.htmlMentionsGraphChunk && (out.first.graphChunks || []).length >= 1;
  const okFirst = out.first.gnodes > 100 && out.first.mainClears >= 1 && out.first.mainClears <= 10 && out.first.offClears <= 3 && out.first.longtaskOver80 <= 6 && out.idle.mainDelta === 0 && out.first.heading.includes('每节点每类保留权重前 4 条');
  const okHover = out.hover.mainDelta >= 1 && out.hover.offDelta === 0;
  const okZoom = out.zoom.mainDelta >= 1 && out.zoom.offDelta >= 1;
  const okSecond = out.second.gnodes > 100 && out.second.offClears <= 2 && out.second.mainClears >= 1 && out.second.mainClears <= 10 && out.second.cacheKeys.length >= 1 && out.second.firstPainted > 0 && out.second.longtasks.length <= out.first.longtasks.length;
  out.assert = { okApi, okLazy, okFirst, okHover, okZoom, okSecond };
  out.pass = okApi && okLazy && okFirst && okHover && okZoom && okSecond;
} catch (e) {
  out.errors.push(String(e.stack || e));
  out.pass = false;
} finally {
  cleanup();
}
const outDir = process.env.PF_OUT_DIR || path.join(REPO, 'tests', 'out'); fs.mkdirSync(outDir, { recursive: true });
fs.writeFileSync(path.join(outDir, 'r2-graph-browser.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(out.pass ? 0 : 1);
