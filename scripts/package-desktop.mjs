#!/usr/bin/env node
// PaperFlow 便携桌面包（R4-5）：生成 dist-desktop/paperflow-portable-<版本>.zip
// 包含服务端、前端构建产物、桌面启动器、MCP server、agent-bridge 与启动脚本（.cmd / .sh）。
// 首次运行首启动脚本会自动 `npm ci --omit=dev` 安装 7 个运行时依赖（需 Node >= 22.5 与网络；也可从开发目录复制 node_modules）。
import fs from 'node:fs';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const OUT_DIR = path.join(ROOT, 'dist-desktop');
const NAME = `paperflow-portable-${pkg.version || '0.0.0'}`;
const files = {};

function add(rel) {
  const abs = path.join(ROOT, rel);
  if (!fs.existsSync(abs)) throw new Error('缺少文件：' + rel);
  files[`${NAME}/${rel}`] = new Uint8Array(fs.readFileSync(abs));
}
function walk(relDir) {
  for (const ent of fs.readdirSync(path.join(ROOT, relDir), { withFileTypes: true })) {
    const rel = path.posix.join(relDir, ent.name);
    if (ent.isDirectory()) walk(rel);
    else add(rel);
  }
}

for (const rel of [
  'package.json', 'package-lock.json', 'README.md',
  'scripts/agent-bridge.mjs', 'scripts/mcp-server.mjs', 'scripts/desktop.mjs', 'scripts/package-desktop.mjs',
]) add(rel);
walk('server');
walk('web/dist');

files[`${NAME}/PaperFlow.cmd`] = strToU8('@echo off\r\ncd /d "%~dp0"\r\nif not exist node_modules (\r\n  echo 首次运行需要安装依赖（Node ^>= 22.5）...\r\n  call npm ci --omit=dev --no-audit --no-fund || exit /b 1\r\n)\r\nnode --disable-warning=ExperimentalWarning scripts\\desktop.mjs\r\n');
files[`${NAME}/PaperFlow.sh`] = strToU8('#!/usr/bin/env sh\ncd "$(dirname "$0")" || exit 1\nif [ ! -d node_modules ]; then\n  echo "首次运行需要安装依赖（Node >= 22.5）..."\n  npm ci --omit=dev --no-audit --no-fund || exit 1\nfi\nexec node --disable-warning=ExperimentalWarning scripts/desktop.mjs\n');
files[`${NAME}/DESKTOP.md`] = strToU8([
  '# PaperFlow 便携桌面包',
  '',
  '## 运行',
  '- 需要 Node.js >= 22.5（内置 node:sqlite）。',
  '- Windows 双击 `PaperFlow.cmd`；macOS / Linux 运行 `sh PaperFlow.sh`（需 chmod +x）。',
  '- 首次运行会自动 `npm ci --omit=dev` 安装运行时依赖（需网络）；也可把开发目录的 `node_modules` 复制到本目录。',
  '- 启动器会在 3100 端口启动本机服务（数据目录为当前目录的 `data/`，可用 `PAPERFLOW_DATA` 覆盖），并用系统里的 Edge/Chrome 以应用窗口打开。',
  '- 只启动服务：`node --disable-warning=ExperimentalWarning server/index.mjs`（默认 3000 端口）。',
  '',
  '## MCP（外部 Agent 接入）',
  '在支持 MCP 的客户端里配置命令：`node scripts/mcp-server.mjs`，前置启动 PaperFlow 服务（PAPERFLOW_URL 默认 http://127.0.0.1:3000）。',
  '',
  '## 说明',
  '- 这是「源码 + 构建产物 + 启动脚本」的便携包，不是原生安装程序；数据/配置都在本目录 `data/`。',
  '- 本机单用户工具，默认仅回环监听、无登录鉴权，请勿暴露到公网。',
  '',
].join('\n'));

fs.mkdirSync(OUT_DIR, { recursive: true });
const zip = zipSync(files, { level: 6 });
const out = path.join(OUT_DIR, `${NAME}.zip`);
const tmp = out + '.tmp';
fs.writeFileSync(tmp, zip);
fs.renameSync(tmp, out);
console.log(JSON.stringify({ ok: true, zip: out, files: Object.keys(files).length, bytes: zip.length }, null, 2));
