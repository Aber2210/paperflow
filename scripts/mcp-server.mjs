#!/usr/bin/env node
// PaperFlow MCP Server（R4-3）：stdio JSON-RPC 2.0（按行分隔），给外部 MCP 客户端提供 PaperFlow 能力。
// 用法：npm run mcp   （PAPERFLOW_URL 可改服务地址，默认 http://127.0.0.1:3000）
// 协议：initialize / notifications/initialized / ping / tools/list / tools/call。
// 工具走本机 HTTP API（复用路由与安全校验），不直接读库；只读工具 + 导入/导出两个显式工具。
import readline from 'node:readline';
import { pathToFileURL } from 'node:url';

export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = { name: 'paperflow', version: '1.0.0' };
export const BASE_URL = () => (process.env.PAPERFLOW_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');

export const TOOLS = [
  {
    name: 'paperflow_search',
    description: '本地混合检索论文库（FTS5 关键词 + 本地向量 RRF 融合）。返回命中论文的标题、年份、期刊、摘要片段与分数。',
    inputSchema: { type: 'object', properties: { q: { type: 'string', description: '关键词或自然语言描述' }, limit: { type: 'number', description: '返回条数（1-50，默认 10）' }, mode: { type: 'string', enum: ['hybrid', 'fts', 'vector'], description: '检索模式（默认 hybrid）' } }, required: ['q'] },
  },
  {
    name: 'paperflow_rag_ask',
    description: '基于库内相关论文回答问题（RAG）：有模型时由模型作答，否则抽取式回答；返回回答与引用论文列表。',
    inputSchema: { type: 'object', properties: { question: { type: 'string', description: '问题' }, topK: { type: 'number', description: '检索论文数（1-10，默认 5）' } }, required: ['question'] },
  },
  {
    name: 'paperflow_get_paper',
    description: '读取单篇论文详情（元数据、精读内容、运行历史、关系）。',
    inputSchema: { type: 'object', properties: { id: { type: 'string', description: '论文 ID（p_xxx）' } }, required: ['id'] },
  },
  {
    name: 'paperflow_stats',
    description: '读取仪表盘统计数据（论文/运行/LLM 用量/追踪器/存储等）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'paperflow_list_collections',
    description: '列出论文分类（集合）及数量。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'paperflow_tracker_overview',
    description: '读取 AI 学术追踪概览（实验室发现/事件台账/覆盖审计摘要）。',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'paperflow_import_link',
    description: '导入 arXiv / DOI / OpenAlex 链接为论文（写操作，会触发元数据与附件抓取）。',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'arXiv / DOI / OpenAlex 链接' }, collections: { type: 'array', items: { type: 'string' }, description: '可选：导入时加入的集合 ID' } }, required: ['url'] },
  },
  {
    name: 'paperflow_export',
    description: '批量导出论文库：bibtex / csv / ris / zotero(CSL-JSON) / json；可按 ids 限定论文。',
    inputSchema: { type: 'object', properties: { format: { type: 'string', enum: ['bibtex', 'csv', 'ris', 'zotero', 'json'], description: '导出格式（默认 bibtex）' }, ids: { type: 'array', items: { type: 'string' }, description: '可选：限定论文 ID 列表' } }, required: ['format'] },
  },
];

function qsOf(params = {}) {
  const u = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') u.set(k, String(v));
  const s = u.toString();
  return s ? '?' + s : '';
}

// 默认 HTTP 调用：指向本机 PaperFlow（或 PAPERFLOW_URL）
export async function httpCall(method, path, body) {
  const r = await fetch(BASE_URL() + path, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  if (!r.ok) throw new Error(`${r.status}: ${typeof data === 'string' ? data.slice(0, 200) : (data?.error || text.slice(0, 200))}`);
  return data;
}

// 不再二次缩进 stringify（大导出 JSON 会被放大 1.3–2 倍并占用大量内存，R8-P3）；MCP 客户端不依赖缩进
const asText = (data) => typeof data === 'string' ? data : JSON.stringify(data);

export async function callTool(name, args = {}, call = httpCall) {
  const a = args && typeof args === 'object' ? args : {};
  let data;
  switch (name) {
    case 'paperflow_search': {
      if (!a.q) throw new Error('缺少参数 q');
      data = await call('GET', '/api/search' + qsOf({ q: a.q, limit: a.limit, mode: a.mode }));
      break;
    }
    case 'paperflow_rag_ask': {
      const question = a.question || a.q;
      if (!question) throw new Error('缺少参数 question');
      data = await call('POST', '/api/rag/ask', { question, topK: a.topK });
      break;
    }
    case 'paperflow_get_paper': {
      if (!a.id) throw new Error('缺少参数 id');
      data = await call('GET', '/api/papers/' + encodeURIComponent(a.id));
      break;
    }
    case 'paperflow_stats': data = await call('GET', '/api/stats'); break;
    case 'paperflow_list_collections': data = await call('GET', '/api/collections'); break;
    case 'paperflow_tracker_overview': data = await call('GET', '/api/tracker/overview'); break;
    case 'paperflow_import_link': {
      if (!a.url) throw new Error('缺少参数 url');
      data = await call('POST', '/api/import/link', { url: a.url, ...(Array.isArray(a.collections) ? { collections: a.collections } : {}) });
      break;
    }
    case 'paperflow_export': {
      const fmt = a.format || 'bibtex';
      if (!TOOLS.find(t => t.name === 'paperflow_export').inputSchema.properties.format.enum.includes(fmt)) throw new Error('不支持的导出格式：' + fmt);
      const ids = Array.isArray(a.ids) && a.ids.length ? a.ids.join(',') : undefined;
      data = await call('GET', '/api/papers/export' + qsOf({ format: fmt, ids }));
      break;
    }
    default: throw new Error('未知工具：' + name);
  }
  return { content: [{ type: 'text', text: asText(data) }] };
}

// 处理单条 JSON-RPC 消息；通知（无 id）返回 null
export async function handleRpc(msg, call = httpCall) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;
  const ok = (result) => isNotification ? null : { jsonrpc: '2.0', id, result };
  const fail = (code, message) => isNotification ? null : { jsonrpc: '2.0', id, error: { code, message } };
  try {
    if (method === 'initialize') {
      return ok({ protocolVersion: params?.protocolVersion || PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null;
    if (method === 'ping') return ok({});
    if (method === 'tools/list') return ok({ tools: TOOLS });
    if (method === 'tools/call') {
      const name = params?.name;
      if (!name) return fail(-32602, '缺少 tools/call 的 name');
      try {
        const result = await callTool(name, params?.arguments || {}, call);
        return ok(result);
      } catch (e) {
        return ok({ content: [{ type: 'text', text: '错误：' + (e?.message || String(e)) }], isError: true });
      }
    }
    return fail(-32601, 'Method not found: ' + method);
  } catch (e) {
    return fail(-32603, String(e?.message || e));
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    const t = line.trim();
    if (!t) return;
    let msg;
    try { msg = JSON.parse(t); } catch { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }) + '\n'); return; }
    let out;
    try { out = await handleRpc(msg); } catch (e) { out = { jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32603, message: String(e?.message || e) } }; }
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  });
  rl.on('close', () => process.exit(0));
}
