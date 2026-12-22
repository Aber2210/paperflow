// 真实 LLM provider 联调：/models 列表 + 一次低成本对话（openai/anthropic/gemini 协议由 server/llm/providers.mjs 适配）
// 凭据只从环境变量读取（GitHub Actions 用 Secrets 注入），不写盘、不打印；输出中不含密钥。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const OUT = process.env.PF_OUT_DIR ? path.resolve(process.env.PF_OUT_DIR) : path.join(REPO, 'tests', 'out');
const WORK = process.env.PF_WORK ? path.join(process.env.PF_WORK, 'live-llm') : path.join(os.tmpdir(), 'paperflow-live', 'llm-' + process.pid);
fs.mkdirSync(WORK, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });
// providers.mjs → http.mjs → db.mjs：先设隔离数据目录，避免在仓库内创建 data/
fs.mkdirSync(path.join(WORK, 'data'), { recursive: true });
fs.mkdirSync(path.join(WORK, 'tmp'), { recursive: true });
process.env.PAPERFLOW_DATA = path.join(WORK, 'data');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp');

const out = { at: new Date().toISOString(), probe: 'live-llm', checks: {}, detail: {}, pass: false };
const setCheck = (name, ok, info) => { out.checks[name] = !!ok; if (info !== undefined) out.detail[name] = info; };

const baseUrl = String(process.env.PF_LLM_BASE_URL || '').trim();
const apiKey = String(process.env.PF_LLM_API_KEY || '').trim();
const model = String(process.env.PF_LLM_MODEL || '').trim();
const protocol = String(process.env.PF_LLM_PROTOCOL || 'openai').trim();
out.config = { base_url: baseUrl.replace(/\/+$/, ''), model, protocol, key_present: !!apiKey, key_len: apiKey.length };

try {
  if (!baseUrl || !apiKey || !model) throw new Error('缺少 PF_LLM_BASE_URL / PF_LLM_API_KEY / PF_LLM_MODEL 环境变量');
  const { listModels, chat } = await import(new URL('../../server/llm/providers.mjs', import.meta.url));
  const provider = { id: 'live', name: 'live', protocol, base_url: baseUrl, api_key: apiKey, extra: '{}' };

  try {
    const ms = await listModels(provider);
    const ids = (ms || []).map(m => m.id);
    out.detail.list_models = { count: ids.length, sample: ids.slice(0, 12), includes_target_model: ids.includes(model) };
    setCheck('list_models', Array.isArray(ids) && ids.length > 0, { count: ids.length, includes_target_model: ids.includes(model) });
  } catch (e) {
    setCheck('list_models', false, { error: String(e.message || e).replace(new RegExp(apiKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***').slice(0, 300) });
  }

  try {
    const r = await chat(provider, model, { system: 'You are a connectivity probe. Follow the instruction exactly.', user: 'Reply with exactly: OK', maxTokens: 64, temperature: 0, timeout: 90 });
    const info = { text: String(r.text || '').trim().slice(0, 80), ms: r.ms, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
    out.detail.chat = info;
    setCheck('chat_ok', typeof r.text === 'string' && /OK/i.test(r.text), info);
  } catch (e) {
    setCheck('chat_ok', false, { error: String(e.message || e).replace(new RegExp(apiKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***').slice(0, 300) });
  }

  // JSON 模式一次（应用内结构化节点依赖 json:true 与 400 回退逻辑）
  try {
    const r = await chat(provider, model, { system: 'Return JSON only.', user: 'Return {"ok":true} as JSON.', maxTokens: 1024, temperature: 0, json: true, timeout: 90 });
    const parsed = JSON.parse(String(r.text).trim().replace(/^```(?:json)?\s*|\s*```$/g, ''));
    out.detail.chat_json = { text: String(r.text || '').trim().slice(0, 100), ms: r.ms, tokensIn: r.tokensIn, tokensOut: r.tokensOut };
    setCheck('chat_json_ok', parsed && parsed.ok === true, out.detail.chat_json);
  } catch (e) {
    setCheck('chat_json_ok', false, { error: String(e.message || e).replace(new RegExp(apiKey.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g'), '***').slice(0, 300) });
  }
} catch (e) {
  out.error = String(e && e.message || e);
  setCheck('config', false, out.error);
}

out.pass = Object.keys(out.checks).length > 0 && Object.values(out.checks).every(Boolean);
fs.writeFileSync(path.join(OUT, 'live-llm.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
process.exit(out.pass ? 0 : 1);
