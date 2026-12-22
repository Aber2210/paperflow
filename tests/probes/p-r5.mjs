// R5 探针：MCP stdio 端到端（initialize / ping / tools/list / 各类 tools/call / 未知工具与未知方法）
// + R5-3 运行中切换通道 / 过期任务清理接口 / R5-4 MathUniverse 状态与同步接口。
// 全部离线：本地隔离服务 + 无外网；不改仓库 data/。
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { REPO, OUT, startServer, waitUp, stop, req } from './lib.mjs';

const checks = {};
const errors = [];
const out = {};
const check = (name, fn) => { try { checks[name] = !!fn(); } catch (e) { checks[name] = false; errors.push(name + ': ' + String(e.message || e).slice(0, 240)); } };
const hadRepoData = fs.existsSync(path.join(REPO, 'data'));

function mcpClient(base) {
  const child = spawn(process.execPath, ['--no-warnings', 'scripts/mcp-server.mjs'], {
    cwd: REPO, env: { ...process.env, PAPERFLOW_URL: base }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = ''; let stderr = '';
  const waiters = new Map();
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    buf += d; let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
      if (!line) continue;
      let msg; try { msg = JSON.parse(line); } catch { continue; }
      const w = waiters.get(msg.id); if (w) { waiters.delete(msg.id); w(msg); }
    }
  });
  let seq = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
    const timer = setTimeout(() => { waiters.delete(id); reject(new Error(`mcp timeout ${method}: ${stderr.slice(-200)}`)); }, 15000);
    waiters.set(id, (m) => { clearTimeout(timer); resolve(m); });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
  const notify = (method, params) => { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); };
  const close = () => { try { child.stdin.end(); child.kill(); } catch {} };
  return { rpc, notify, close };
}
const textOf = (r) => r?.result?.content?.[0]?.text || '';
const parseText = (r) => { try { return JSON.parse(textOf(r)); } catch { return null; } };

const s = startServer('r5', 39132);
let mcp = null;
try {
  await waitUp(s);
  // 隔离库中插入一篇探针论文（不触发网络）
  const nowIso = new Date().toISOString();
  const db = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  db.prepare("INSERT INTO papers(id,source,kind,title,abstract,status,collections,tags,sources,meta,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run('p_r5_mcp', 'manual', 'paper', 'MCP stdio probe: transformer attention routing', 'A probe paper about transformer attention and sparse retrieval.', 'read', '["inbox"]', '["transformer"]', '["manual"]', '{}', nowIso, nowIso);
  db.close();
  await req(s, 'POST', '/api/search/reindex', {});

  // ---------- R5-3 / R5-4 HTTP 接口（隔离空库） ----------
  const badRoute = await req(s, 'POST', '/api/runs/probe-id/route', { route: 'bogus' });
  const missRoute = await req(s, 'POST', '/api/runs/__no_such__/route', { route: 'model' });
  const cleanup = await req(s, 'POST', '/api/agent/cleanup', {});
  const muStatus = await req(s, 'GET', '/api/mathuniverse/status');
  const muSync = await req(s, 'POST', '/api/mathuniverse/sync', {});
  const settings = await req(s, 'GET', '/api/settings');
  out.http = { badRoute: badRoute.status, missRoute: missRoute.status, cleanup: cleanup.status, mathStatus: muStatus.status, mathSync: muSync.status, mathSyncBody: muSync.json };
  check('r5_route_validation', () => badRoute.status === 400 && missRoute.status === 404 && /通道/.test(String(badRoute.json?.error || '')));
  check('r5_agent_cleanup_api', () => cleanup.status === 200 && cleanup.json?.ok === true && typeof cleanup.json.cancelled === 'number' && typeof cleanup.json.recovered === 'number');
  check('r5_mathuniverse_api', () => muStatus.status === 200 && muStatus.json?.url === '/math-universe/main.html' && muSync.status === 200 && ('ok' in (muSync.json || {}) || 'skipped' in (muSync.json || {})));
  check('r5_settings_public', () => settings.status === 200 && 'mathuniverse.autoSync' in (settings.json || {}) && 'mathuniverse.dir' in (settings.json || {}));

  // 运行中切通道：waiting_agent 运行（含 pending 任务）切 model → 任务 handed_over、运行继续并完成（用 llm.fake 离线走完）
  await req(s, 'PUT', '/api/settings', { 'llm.fake': true });
  const db2 = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
  db2.prepare("INSERT INTO runs(id,paper_id,kind,status,progress,current,trigger,config,stats,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run('run_r5_probe', 'p_r5_mcp', 'manual', 'waiting_agent', 0.1, 'block01', 'manual', JSON.stringify({ lane: 'direct', mode: 'agent' }), '{}', nowIso);
  db2.prepare("INSERT INTO nodes(run_id,key,title,idx,status) VALUES(?,?,?,?,?)").run('run_r5_probe', 'block01', 'Block 01', 0, 'waiting_agent');
  db2.prepare("INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,status,est_tokens,created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run('at_r5_probe', 'run_r5_probe', 'p_r5_mcp', 'block01', 'block01', 'do it', 'pending', 10, nowIso);
  db2.close();
  const sw = await req(s, 'POST', '/api/runs/run_r5_probe/route', { route: 'model' });
  let detail = null; let taskStatus = null; let leftWait = false;
  for (let i = 0; i < 100; i++) {
    detail = (await req(s, 'GET', '/api/runs/run_r5_probe')).json;
    const d3 = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    taskStatus = d3.prepare("SELECT status FROM agent_tasks WHERE id='at_r5_probe'").get()?.status || null;
    d3.close();
    if (detail && detail.status !== 'waiting_agent' && detail.status !== 'queued' && detail.status !== 'running') { leftWait = true; break; }
    await new Promise((r) => setTimeout(r, 150));
  }
  out.route_switch = { post: sw.status, mode: sw.json?.mode, forced: sw.json?.forced, taskStatus, runStatus: detail?.status };
  check('r5_route_switch_handover', () => sw.status === 200 && sw.json?.mode === 'model' && sw.json?.forced === 'model' && taskStatus === 'handed_over');
  check('r5_route_switch_run_leaves_waiting', () => leftWait && detail && detail.status !== 'waiting_agent');
  await req(s, 'PUT', '/api/settings', { 'llm.fake': false });

  // ---------- MCP stdio 端到端 ----------
  mcp = mcpClient(s.base);
  const init = await mcp.rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r5-probe', version: '1' } });
  mcp.notify('notifications/initialized', {});
  const ping = await mcp.rpc('ping', {});
  const list = await mcp.rpc('tools/list', {});
  const toolNames = (list?.result?.tools || []).map((t) => t.name);
  const cSearch = await mcp.rpc('tools/call', { name: 'paperflow_search', arguments: { q: 'transformer attention', limit: 5 } });
  const cStats = await mcp.rpc('tools/call', { name: 'paperflow_stats', arguments: {} });
  const cPaper = await mcp.rpc('tools/call', { name: 'paperflow_get_paper', arguments: { id: 'p_r5_mcp' } });
  const cExport = await mcp.rpc('tools/call', { name: 'paperflow_export', arguments: { format: 'bibtex', ids: ['p_r5_mcp'] } });
  const cCols = await mcp.rpc('tools/call', { name: 'paperflow_list_collections', arguments: {} });
  const cUnknown = await mcp.rpc('tools/call', { name: 'paperflow_no_such_tool', arguments: {} });
  const badMethod = await mcp.rpc('no/such-method', {});
  const searchData = parseText(cSearch); const statsData = parseText(cStats); const paperData = parseText(cPaper);
  out.mcp = {
    init: init?.result?.serverInfo, tools: toolNames, pingError: ping?.error || null,
    search_hits: searchData?.items?.length ?? null, paper_title: paperData?.paper?.title || null,
    export_head: textOf(cExport).slice(0, 80), unknown_isError: cUnknown?.result?.isError === true,
    badMethod_code: badMethod?.error?.code ?? null,
  };
  check('mcp_initialize', () => init?.result?.serverInfo?.name === 'paperflow' && typeof init?.result?.protocolVersion === 'string' && init?.result?.capabilities?.tools);
  check('mcp_ping', () => ping && !ping.error && ping.result && typeof ping.result === 'object');
  check('mcp_tools_list', () => toolNames.length === 8
    && ['paperflow_search', 'paperflow_rag_ask', 'paperflow_get_paper', 'paperflow_stats', 'paperflow_list_collections', 'paperflow_tracker_overview', 'paperflow_import_link', 'paperflow_export'].every((n) => toolNames.includes(n))
    && (list?.result?.tools || []).every((t) => t.inputSchema && typeof t.description === 'string'));
  check('mcp_tool_search', () => Array.isArray(searchData?.items) && searchData.items.some((x) => x.id === 'p_r5_mcp'));
  check('mcp_tool_stats', () => (statsData?.papers?.total ?? 0) >= 1 && typeof statsData?.runs?.total === 'number');
  check('mcp_tool_get_paper', () => paperData?.paper?.id === 'p_r5_mcp' && String(paperData?.paper?.title || '').includes('MCP stdio probe'));
  check('mcp_tool_export_bibtex', () => /@\w+\{/.test(textOf(cExport)) && textOf(cExport).includes('MCP stdio probe'));
  check('mcp_tool_list_collections', () => Array.isArray(parseText(cCols)) && parseText(cCols).some((c) => c.id === 'inbox'));
  check('mcp_unknown_tool_is_error', () => cUnknown?.result?.isError === true && /未知工具/.test(textOf(cUnknown)));
  check('mcp_unknown_method_32601', () => badMethod?.error?.code === -32601);
} catch (e) {
  errors.push('run: ' + String(e.stack || e).slice(0, 400));
} finally {
  if (mcp) mcp.close();
  await stop(s);
}
check('no_repo_data_created', () => hadRepoData || !fs.existsSync(path.join(REPO, 'data')));
check('no_errors', () => errors.length === 0);

out.generated_at = new Date().toISOString();
out.checks = checks;
out.errors = errors;
out.pass = Object.values(checks).every(Boolean);
fs.mkdirSync(OUT, { recursive: true });
fs.writeFileSync(path.join(OUT, 'r5.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify({ pass: out.pass, checks, errors }, null, 2));
process.exit(out.pass ? 0 : 1);
