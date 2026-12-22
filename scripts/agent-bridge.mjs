#!/usr/bin/env node
// Agent 桥接 CLI：未配置模型时，由外部 Agent（如 WorkBuddy）通过本脚本领取并提交任务。
//   node scripts/agent-bridge.mjs next              # 领取最早的待处理任务（完整指令输出到 stdout，并落盘到临时目录）
//   node scripts/agent-bridge.mjs list [status]     # 列出任务
//   node scripts/agent-bridge.mjs show <id>         # 查看任务指令
//   node scripts/agent-bridge.mjs submit <id> <file>  # 提交结果（JSON 或 Markdown 文件）
//   node scripts/agent-bridge.mjs stats             # 概览
//   node scripts/agent-bridge.mjs export            # 导出全部待处理任务（NDJSON）
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const BASE = process.env.PAPERFLOW_URL || 'http://127.0.0.1:3000';
// 临时目录跟随系统临时目录（台账 F-29：原先硬编码 D: 盘；可用 PAPERFLOW_TMP 覆盖）
const OUT = process.env.PAPERFLOW_TMP || path.join(os.tmpdir(), 'paperflow');
// Agent 身份（台账 F-13）：领取时记录 claimed_by，提交时校验必须一致；并行 Agent 请用 PAPERFLOW_AGENT 区分
const AGENT = process.env.PAPERFLOW_AGENT || ('bridge-' + os.hostname());
const [cmd = 'stats', a1, a2] = process.argv.slice(2);

// 临时任务文件清理（R8-P3）：tasks/<id>.md 会随领取不断累积；每次 next 保留最近 200 个 / 7 天内，其余清理
function pruneTasks(dir) {
  try {
    const files = fs.readdirSync(dir).map(f => { const p = path.join(dir, f); let st; try { st = fs.statSync(p); } catch { return null; } return st.isFile() ? { p, mtimeMs: st.mtimeMs } : null; }).filter(Boolean).sort((a, b) => b.mtimeMs - a.mtimeMs);
    const cutoff = Date.now() - 7 * 86400e3;
    for (let i = 0; i < files.length; i++) if (i >= 200 || files[i].mtimeMs < cutoff) { try { fs.unlinkSync(files[i].p); } catch {} }
  } catch {}
}

async function api(method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await r.text(); let data; try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!r.ok) throw new Error(`${r.status}: ${data.error || text}`);
  return data;
}

try {
  // 续约「Agent 会话租约」：只要外部 Agent / 定时任务在用桥接命令，路由就保持 Agent 模式；停用 15 分钟后自动回落 provider 模式
  try { await api('POST', '/api/agent/presence', { source: 'agent-bridge:' + cmd }); } catch {}
  if (cmd === 'next') {
    const qs = new URLSearchParams({ agent: AGENT });
    if (process.env.PAPERFLOW_PAPERS) qs.set('papers', process.env.PAPERFLOW_PAPERS);
    const t = await api('POST', '/api/agent/next?' + qs.toString());   // 领取会写 claimed_at：用 POST（GET 仅为兼容保留）；PAPERFLOW_PAPERS=id1,id2 只领取指定论文的任务
    if (!t.id) { console.error(t.message || '没有待处理的 Agent 任务'); process.exit(3); }
    fs.mkdirSync(path.join(OUT, 'tasks'), { recursive: true });
    pruneTasks(path.join(OUT, 'tasks'));
    const file = path.join(OUT, 'tasks', t.id + '.md');
    fs.writeFileSync(file, t.instruction);
    console.error(`任务 ${t.id} · 节点 ${t.node_key} · ${t.title} · 预估 ${t.est_tokens} tokens${t.redispatched ? '\n注意：此任务此前被其他 Agent 领取但超过租约未提交，现重新发放给你' : `\n已领取（租约 ${Math.round((t.leaseMs || 0) / 60000)} 分钟内其他 Agent 不会重复领取；请尽快提交）`}\n领取身份 ${t.claimed_by || AGENT}（提交需同一身份；可用 PAPERFLOW_AGENT 指定）\n已写入 ${file}\n提交：node scripts/agent-bridge.mjs submit ${t.id} <结果文件>`);
    process.stdout.write(t.instruction + '\n');
  } else if (cmd === 'list') {
    const d = await api('GET', `/api/agent/tasks?limit=100${a1 ? '&status=' + a1 : ''}`);
    console.log(`待处理 ${d.pending}`);
    for (const t of d.items) console.log(`${t.id}  ${t.status.padEnd(12)} ${String(t.node_key).padEnd(16)} ${String(t.est_tokens || 0).padStart(6)} tok  ${t.title}`);
  } else if (cmd === 'show') {
    const t = await api('GET', '/api/agent/tasks/' + a1);
    process.stdout.write(t.instruction + '\n');
  } else if (cmd === 'submit') {
    const text = fs.readFileSync(a2, 'utf8');
    const r = await api('POST', '/api/agent/tasks/' + a1 + '/submit', { result: text, reviewer: AGENT, agent: AGENT });
    console.log('已提交', r);
  } else if (cmd === 'export') {
    const r = await fetch(BASE + '/api/agent/export'); const text = await r.text();
    if (!r.ok) throw new Error(`导出失败 HTTP ${r.status}：${text.slice(0, 200)}`);   // 此前未检查 r.ok，403/500 的错误 JSON 也会被当作任务导出成文件
    const file = path.join(OUT, 'agent-tasks-' + Date.now() + '.ndjson');
    fs.writeFileSync(file, text); console.log(`已导出到 ${file}`);
  } else {
    const [h, t] = await Promise.all([api('GET', '/api/health'), api('GET', '/api/agent/tasks?limit=5')]);
    console.log(JSON.stringify({ server: h, pending: t.pending, recent: t.items.map(x => ({ id: x.id, status: x.status, node: x.node_key, title: x.title })) }, null, 2));
  }
} catch (e) { console.error('Agent 桥接失败：', e.message); process.exit(1); }
