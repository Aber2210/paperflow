#!/usr/bin/env node
// PaperFlow 桌面启动器（R4-5）：启动本机服务并用 Edge/Chrome 的应用窗口模式打开（浏览器外壳，不是原生安装包）。
// 用法：npm run desktop [-- --check | --no-open]
//   --check    只检查产物/服务文件/可用浏览器并输出 JSON（不启动任何进程）
//   --no-open  只启动服务不打开窗口
// 端口：PAPERFLOW_DESKTOP_PORT 或 PORT，默认 3100；数据目录沿用 PAPERFLOW_DATA 或仓库 data/。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = new Set(process.argv.slice(2));

function findBrowser() {
  const cands = [];
  if (process.platform === 'win32') {
    const bases = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
    for (const b of bases) for (const rel of ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe', 'Chromium/Application/chrome.exe']) cands.push(path.join(b, rel));
  } else if (process.platform === 'darwin') {
    cands.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    for (const n of ['microsoft-edge', 'google-chrome', 'chromium', 'chromium-browser']) for (const d of ['/usr/bin', '/usr/local/bin']) cands.push(path.join(d, n));
  }
  return cands.find(f => fs.existsSync(f)) || null;
}

function check() {
  const dist = fs.existsSync(path.join(ROOT, 'web', 'dist', 'index.html'));
  const server = fs.existsSync(path.join(ROOT, 'server', 'index.mjs'));
  return { ok: dist && server, root: ROOT, dist, server, browser: findBrowser(), node: process.version, platform: process.platform };
}

if (argv.has('--check')) {
  const r = check();
  console.log(JSON.stringify(r, null, 2));
  process.exit(r.ok ? 0 : 1);
}

const info = check();
if (!info.ok) {
  console.error('缺少启动文件：' + [!info.dist ? 'web/dist/index.html（请先 npm run build）' : '', !info.server ? 'server/index.mjs' : ''].filter(Boolean).join('、'));
  process.exit(1);
}

const port = +(process.env.PAPERFLOW_DESKTOP_PORT || process.env.PORT || 3100);
const base = `http://127.0.0.1:${port}`;
async function isUp() { try { const r = await fetch(base + '/api/health', { signal: AbortSignal.timeout(1200) }); return r.ok; } catch { return false; } }

let child = null;
if (!(await isUp())) {
  child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.mjs'], {
    cwd: ROOT,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  let up = false;
  for (let i = 0; i < 100; i++) { if (await isUp()) { up = true; break; } await new Promise(r => setTimeout(r, 200)); }
  if (!up) { try { child.kill(); } catch {} console.error('服务启动失败（端口 ' + port + '）'); process.exit(1); }
}
console.log('PaperFlow 已就绪：' + base);

const stop = () => { if (child) try { child.kill(); } catch {} process.exit(0); };

if (!argv.has('--no-open')) {
  if (info.browser) {
    const profile = path.join(os.tmpdir(), 'paperflow-desktop-profile');
    const b = spawn(info.browser, [`--app=${base}`, '--user-data-dir=' + profile, '--no-first-run', '--no-default-browser-check'], { stdio: 'ignore' });
    b.on('exit', () => { if (child) try { child.kill(); } catch {} process.exit(0); });
  } else {
    console.log('未检测到 Edge/Chrome，请手动在浏览器打开：' + base);
    if (!child) process.exit(0);
  }
} else if (!child) process.exit(0);

process.on('SIGINT', stop);
process.on('SIGTERM', stop);
