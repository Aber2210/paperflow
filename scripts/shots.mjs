// 无头 Edge (CDP) 冒烟：打开各页面、收集控制台/网络错误、截图到 PAPERFLOW_TMP（默认系统临时目录/paperflow）/shots
//   node scripts/shots.mjs [route ...]     默认全部路由；route 形如 /library（可带查询串）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EDGE = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
const BASE = process.env.PAPERFLOW_URL || 'http://127.0.0.1:3000';
const OUT = process.env.PAPERFLOW_TMP || path.join(os.tmpdir(), 'paperflow'); const SHOTS = path.join(OUT, 'shots'); fs.mkdirSync(SHOTS, { recursive: true });
const PORT = 9333 + Math.floor(Math.random() * 400);
// Git Bash 会把 /run/x 转成 Windows 路径：把开头的盘符路径还原为路由
const fix = (s) => { const m = /^[A-Za-z]:[\\/].*?[\\/]([a-z]+[\\/][^\\/]+)$/i.exec(s); return m ? '/' + m[1].replace(/\\/g, '/') : s; };
const routes = process.argv.slice(2).length ? process.argv.slice(2).map(fix) : ['/', '/library', '/tracker', '/graph', '/exports', '/settings', '/settings?tab=agent', '/settings?tab=models'];
const WIDE = new Set(['/run', '/graph']);
const sleep = ms => new Promise(r => setTimeout(r, ms));

const profile = path.join(process.env.TEMP || OUT, 'pf-edge-' + PORT);
// 子进程与异常清理提前注册：Edge 启动失败 / ws 连接异常时也要 kill，不能等主循环跑完才挂处理器（台账 be3f7d）
let edge = null;
const cleanup = () => { try { if (edge) edge.kill(); } catch {} };
process.on('uncaughtException', e => { console.error('未捕获异常:', e?.stack || e); cleanup(); process.exit(2); });
process.on('unhandledRejection', e => { console.error('未处理拒绝:', e?.stack || e); cleanup(); process.exit(2); });
edge = spawn(EDGE, ['--headless=new', `--remote-debugging-port=${PORT}`, `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', '--window-size=1440,900', 'about:blank'], { stdio: 'ignore' });
let wsUrl; for (let i = 0; i < 40; i++) { try { const l = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json(); wsUrl = l.find(t => t.type === 'page')?.webSocketDebuggerUrl; if (wsUrl) break; } catch {} await sleep(250); }
if (!wsUrl) { console.error('无法连接 Edge CDP'); cleanup(); process.exit(1); }
const ws = new WebSocket(wsUrl); await new Promise(r => ws.addEventListener('open', r));
let seq = 0; const pending = new Map(); const errors = [];
ws.addEventListener('message', ev => { const m = JSON.parse(ev.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.method === 'Runtime.exceptionThrown') errors.push('[exception] ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 400));
  if (m.method === 'Runtime.consoleAPICalled' && ['error', 'warning'].includes(m.params.type)) errors.push(`[console.${m.params.type}] ` + m.params.args.map(a => a.value ?? a.description ?? '').join(' ').slice(0, 300));
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') errors.push(`[log] ${m.params.entry.text} ${m.params.entry.url || ''}`.slice(0, 300));
  if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) errors.push(`[http ${m.params.response.status}] ${m.params.response.url}`);
  if (m.method === 'Network.loadingFailed' && !m.params.canceled) errors.push(`[net] ${m.params.errorText}`);
});
const send = (method, params = {}) => new Promise((res, rej) => { const id = ++seq; const t = setTimeout(() => { pending.delete(id); rej(new Error(method + ' 超时')); }, 20000); pending.set(id, m => { clearTimeout(t); m.error ? rej(new Error(method + ': ' + JSON.stringify(m.error))) : res(m); }); ws.send(JSON.stringify({ id, method, params })); });
await send('Page.enable'); await send('Runtime.enable'); await send('Log.enable'); await send('Network.enable');
let failed = 0;
try {
for (const route of routes) {
  errors.length = 0;
  const [r, q] = route.split('?');
  const name = (route.replace(/[^a-z0-9]+/gi, '_').replace(/^_|_$/g, '') || 'home') + '.png';
  try {
    process.stderr.write(`[${route}] 导航…\n`);
    await send('Emulation.setDeviceMetricsOverride', { width: WIDE.has(r) || r.startsWith('/run') ? 1500 : 1380, height: r === '/' ? 2600 : 1100, deviceScaleFactor: 1, mobile: false });
    await send('Page.navigate', { url: BASE + '/#' + route });
    // 轮询等待应用真正挂载（#root 有子节点且 readyState 完成），超时 8s 后退回固定等待；替代原先固定 sleep（台账 18d6cc）
    const deadline = Date.now() + 8000; let mounted = false;
    while (Date.now() < deadline) {
      await sleep(120);
      try {
        const rdy = await send('Runtime.evaluate', { expression: "document.readyState === 'complete' && !!document.querySelector('#root')?.children.length", returnByValue: true });
        if (rdy.result?.result?.value) { mounted = true; break; }
      } catch {}
    }
    await sleep(mounted ? (r === '/' ? 1200 : 700) : 1500);   // 挂载后再等首屏数据/图表渲染收尾
    process.stderr.write(`[${route}] 截图…\n`);
    const full = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(path.join(SHOTS, name), Buffer.from(full.result.data, 'base64'));
    const st = await send('Runtime.evaluate', { expression: `JSON.stringify({title: document.title, h1: document.querySelector('h1')?.textContent, cards: document.querySelectorAll('.card').length, bodyChars: document.body.innerText.length, height: document.documentElement.scrollHeight, crash: document.querySelector('.crash')?.innerText?.slice(0,200) || null})`, returnByValue: true });
    console.log(`${route}  →  ${name}\n   ${st.result?.result?.value}`);
    for (const e of [...new Set(errors)]) console.log('   ⚠ ' + e);
  } catch (e) { failed++; console.log(`${route}  ✕ 失败：${e.message}`); for (const e2 of [...new Set(errors)]) console.log('   ⚠ ' + e2); }
}
} finally {
  try { ws.close(); } catch {}
  cleanup();
}
process.exit(failed ? 1 : 0);
