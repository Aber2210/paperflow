// LLM 路由层：自动档位推断 · 高低档降级链 · 调用记账 · 无模型时生成 Agent 自包含任务
import { q, q1, run, J, S, now, uid, getSetting, setSetting } from '../db.mjs';
import { chat } from './providers.mjs';
import { checkLimits } from './limits.mjs';
import { fakeResult, fakeModeOf } from './fake.mjs';
import { compile, tok } from '../pipeline/compiler.mjs';
import { costOf, normalizePricing, budgetCheck } from './pricing.mjs';

// 档位判定实现见下方 inferTier（2026-12-12 重写；2026-12-21 规则口径：① 小体量直接低档 →
// ② 名称高位标记（opus/pro/o1/o3/reason/70b…）且无降档后缀为高档 → ③ 上下文 ≥1M 为高档门槛，
// 带降档后缀（flash/next/instruct/chat/-it）只有 deepseek/glm/qwen3|qwen4 主力家族留中档 → ④ 其余（含 <256k）低档）
//   ① 1M 上下文是高档门槛；② 名里不带降档后缀（flash / next / instruct / chat / -it）才算高档；
//   ③ 带后缀降一档，但只有 deepseek / glm / qwen3|qwen4 这几个主力家族的 flash 变体降下来还能当中档；
//   ④ 上下文不足（< 256k）的一律低档；⑤ 小体量（lite / mini / small / A3B 这类小激活参数）直接低档。
// 反例（都被判为低档）：Qwen4-35B-A3B（活跃 3B）、sensenova-6.8-flash（家族不够强）、Sage-S2.1-Flash（512k 且非主力家族）。
// 「pro」不算降档后缀（kimi-k3.1-pro 是更大体量，仍属高档）。
// 小体量标记按词边界匹配：原先裸 /mini/ 会把 gemini-pro 误命中小体量直接判低档（台账 F-27 同根因）。
const SMALL_RE = /(?:^|[-_.\s])(?:lite|mini|small|tiny)(?![a-z])|\ba\d+b\b/i;
const DEMOTE_RE = /flash|next|instruct|chat|-it\b/i;
const MID_FAMILY_RE = /deepseek|glm|qwen[34](?:\.\d)?/i;
// 名称高位标记（README「AI 配置」口径：opus|pro|o1|o3|reason|70b… → 高档）：
// 此前只按「上下文 ≥1M」判高档，导致 200k 上下文的 claude-opus-4 / o1 / o3 被判低档（台账 F-27）。
// 小体量后缀与降档后缀优先（o3-mini / xxx-flash 仍走低档/降档逻辑）。
const HIGH_NAME_RE = /opus|reason|(?:^|[^a-z0-9])o[13](?![a-z0-9])|(?:^|[^a-z0-9])pro(?![a-z0-9])|\b\d{2,3}b\b/i;

// 网关类瞬时错误：同一模型原地重试一次。
// AMD 的 502「Model gateway is unavailable」是瞬时抖动，立刻降级到链上下一个模型往往同样不可用，
// 结果是白白消耗一次调用、并把这次上下文丢掉。实测同模型等 2s 重试一次可把成功率从 ~60% 提到 ~80%（2026-12-14）。
// 不重试 429：日额度或限流类错误重试无益，只会拖慢降级。
const TRANSIENT_RE = /HTTP 50[234]|Model gateway is unavailable|Bad Gateway|Service Unavailable/i;
const GATEWAY_RETRY_DELAY_MS = 2000;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
export function inferTier(id, ctx) {
  const s = String(id || '');
  const n = Number(ctx) || 0;
  if (SMALL_RE.test(s)) return 'low';
  const midFamily = MID_FAMILY_RE.test(s);
  const demoted = DEMOTE_RE.test(s);
  if (HIGH_NAME_RE.test(s) && !demoted) return 'high';
  if (n >= 1000000) return demoted ? (midFamily ? 'medium' : 'low') : 'high';
  if (n >= 262144) return demoted && midFamily ? 'medium' : 'low';
  return 'low';
}

function rawProviders() { return q('SELECT * FROM providers ORDER BY sort, created_at'); }
// providers 可显式传入：routerState 等同一次请求里需要多处结果时只查一次库
export function activeModels(providers = rawProviders()) {
  const out = [];
  for (const p of providers) {
    if (!p.enabled) continue;
    const extra = J(p.extra, {});
    for (const m of q('SELECT * FROM models WHERE provider_id=? AND enabled=1 ORDER BY rowid', p.id)) {
      out.push({ provider: p, model: { ...m, extra }, tier: m.tier === 'auto' || !m.tier ? inferTier(m.id, m.context_window) : m.tier });
    }
  }
  return out;
}
export function groups(providers = rawProviders()) {
  const g = { low: [], medium: [], high: [] };
  for (const x of activeModels(providers)) g[x.tier]?.push(x);
  return g;
}
export function chainFor(stepTier) {
  const g = groups();
  // 与 README / 设置页一致：高档节点沿「高→中→低」降级，低档节点沿「低→中→高」（台账 F-08：此前高档误从中档起）。
  const order = stepTier === 'low' ? ['low', 'medium', 'high'] : ['high', 'medium', 'low'];
  return order.flatMap(t => g[t]);
}
// ---------- Agent 会话租约（presence）----------
// 路由口径（2026-12-17 用户指示）：只有在定时任务或 Agent（含其派发的 subagent）正在运行时才进 Agent 模式，
// 其余时间走外部 provider（模型模式）。Agent 侧通过 POST /api/agent/presence（或 agent-bridge 任一命令）续约；
// 默认租约 15 分钟（每次续约延到 now+ttl），过期即自动回落 provider 模式。手动「交还模型」可调 /api/agent/handover。
// R8-P2-16：三条 settings 合并为单键 `agent.presence`（JSON），每次 claim/submit 只写一行；读取兼容旧三键。
const PRESENCE_KEY = 'agent.presence';
export function touchAgentPresence({ ttlSec = 900, source = '' } = {}) {
  const ttl = Math.max(30, Math.min(6 * 3600, +ttlSec || 900));
  const until = new Date(Date.now() + ttl * 1000).toISOString();
  const prev = agentPresence();
  const src = source ? String(source).slice(0, 80) : (prev.source || null);
  setSetting(PRESENCE_KEY, { until, at: now(), source: src });
  return { active: true, until, ttlSec: ttl, source: src };
}
export function agentPresence() {
  const p = getSetting(PRESENCE_KEY, null);
  if (p && typeof p === 'object') return { active: !!p.until && new Date(p.until).getTime() > Date.now(), until: p.until || null, at: p.at || null, source: p.source || null };
  const until = getSetting('agent.presenceUntil', null); const at = getSetting('agent.presenceAt', null);
  return { active: !!until && new Date(until).getTime() > Date.now(), until, at, source: getSetting('agent.presenceSource', null) };
}
export const agentPresenceActive = () => agentPresence().active;
export function clearAgentPresence() { setSetting(PRESENCE_KEY, { until: null, at: null, source: null }); return agentPresence(); }   // 手动结束 Agent 会话（立即回落 provider 模式）

export function mode() {
  // 默认处理通道（与 routeFor('tracker') 一致）：默认 Agent；仅在显式允许自动任务走 provider
  // （tracker.agentOnly === false 且存在可用模型）时才显示模型模式。
  return routeFor('tracker') === 'model' ? 'model' : 'agent';
}
// 按运行种类/触发方式决定路由（2026-12-22 晚用户指示：默认 Agent 处理）：
//   · 默认 Agent：追踪器自动采集/自动深读/每日速读/评审/事件核查等后台任务交给 Agent（task 队列）。
//   · 外部 provider 只处理两类主动操作：
//       ① 手动导入的论文（kind === 'manual'，直连通道）；
//       ② 手动激活的运行/流水线队列（opts.manual === true：点「精读 / 开始精读 / 批量精读 / 精读未读材料 / 手动解读」等）。
//   · force:'model' / force:'agent' 与运行中「切模型 / 切 Agent」由调用方显式指定。
//   · Agent 会话租约有效期内一律 Agent。
//   · 兼容开关 tracker.agentOnly === false：显式允许自动 tracker 任务也走 provider（默认不开启）。
export function routeFor(kind, { manual = false } = {}) {
  if (agentPresenceActive()) return 'agent';
  const has = activeModels().length > 0;
  if (!has) return 'agent';
  if (kind === 'manual') return 'model';
  if (manual) return 'model';
  return getSetting('tracker.agentOnly', true) === false ? 'model' : 'agent';
}

export function routerState() {
  // 一次取全：此前 rawProviders() 调用 2 次、activeModels() 经 mode()/groups()/models 共 3 次
  const rp = rawProviders(); const models = activeModels(rp);
  const g = { low: [], medium: [], high: [] }; for (const x of models) g[x.tier]?.push(x);
  const presence = agentPresence();
  return {
    // 默认模式按路由口径给出（默认 Agent；tracker.agentOnly=false 且模型可用时为 model），
    // 另给 manualRoute 表示手动导入/手动激活是否可走 provider（供界面文案使用）。
    mode: routeFor('tracker'),
    manualRoute: models.length ? 'model' : 'agent',
    presence, providers: rp.length, enabledProviders: rp.filter(p => p.enabled).length,
    models: models.map(x => ({ provider: x.provider.name, providerId: x.provider.id, protocol: x.provider.protocol, id: x.model.id, label: x.model.label || x.model.id, tier: x.tier })),
    high: g.high.length, low: g.low.length, medium: g.medium.length,
    pendingAgent: q1('SELECT COUNT(*) c FROM agent_tasks WHERE status=?', 'pending')?.c || 0,
  };
}

// 截断修复：模型输出被 max_tokens 截断时 JSON 缺右括号（也可能停在字符串中间），按括号栈补齐后再解析。
// 板块 6（图表解析）单次要吐 2600 token 的 JSON，最容易撞上这个。
function closeTruncated(t) {
  const stack = []; let inStr = false, esc = false;
  for (let i = 0; i < t.length; i++) {
    const ch = t[i];
    if (inStr) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === '{' || ch === '[') stack.push(ch === '{' ? '}' : ']');
    else if (ch === '}' || ch === ']') stack.pop();
  }
  let out = t;
  if (inStr) out += '"';
  out = out.replace(/[,\s]+$/, '');
  return out + stack.reverse().join('');
}

export function parseJson(text) {
  if (!text) return null;
  let t = String(text).trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) t = t.slice(a, b + 1);
  try { return JSON.parse(t); } catch {}
  try { return JSON.parse(t.replace(/,\s*([}\]])/g, '$1').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')); } catch {}
  try { const fixed = closeTruncated(t.replace(/,\s*([}\]])/g, '$1').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')); const o = JSON.parse(fixed); if (o && typeof o === 'object') return o; } catch {}
  return null;
}

// ---------- 成本计价与预算熔断（R4-6） ----------
// 价格表与日/月上限存在 settings（llm.pricing / llm.dailyBudgetUsd / llm.monthlyBudgetUsd）；
// 上限为 0 表示不限。llmCall 在真正发起任何模型调用前检查，达到上限直接抛错（budget 字段带状态）。
export function pricingNow() { return normalizePricing(getSetting('llm.pricing', null)); }
let _budgetCache = null;
export function budgetStatus() {
  const today = new Date().toISOString().slice(0, 10); const month = today.slice(0, 7);
  const dailyLimit = +getSetting('llm.dailyBudgetUsd', 0) || 0; const monthlyLimit = +getSetting('llm.monthlyBudgetUsd', 0) || 0;
  // 轻量 memo（R8-P3）：按 (today, month, 调用行数, 最大自增 id) 判定账本是否变化；
  // 无新调用时跳过两次 SUM（44k 行聚合），有新写入（包括外部连接 raw INSERT）立即重算。
  const chkRow = q1('SELECT COUNT(*) c, COALESCE(MAX(id),0) m FROM llm_calls');
  let sums;
  if (_budgetCache && _budgetCache.today === today && _budgetCache.month === month && _budgetCache.c === chkRow.c && _budgetCache.m === chkRow.m) sums = _budgetCache.sums;
  else {
    const daily = q1('SELECT COALESCE(SUM(cost),0) c FROM llm_calls WHERE substr(ts,1,10)=?', today)?.c || 0;
    const monthly = q1('SELECT COALESCE(SUM(cost),0) c FROM llm_calls WHERE substr(ts,1,7)=?', month)?.c || 0;
    sums = { daily, monthly };
    _budgetCache = { today, month, c: chkRow.c, m: chkRow.m, sums };
  }
  const daily = sums.daily, monthly = sums.monthly;
  const chk = budgetCheck({ dailyCost: daily, monthlyCost: monthly, dailyLimit, monthlyLimit });
  return { today, month, dailyCostUsd: +daily.toFixed(6), monthlyCostUsd: +monthly.toFixed(6), dailyLimitUsd: dailyLimit, monthlyLimitUsd: monthlyLimit, blocked: chk.blocked, reason: chk.reason };
}
function logCall(o) {
  const cost = o.ok ? costOf(pricingNow(), o.provider, o.model, o.tokensIn, o.tokensOut) : 0;
  run('INSERT INTO llm_calls(ts,run_id,node_key,provider,model,tier,tokens_in,tokens_out,ms,ok,error,cost) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
    now(), o.runId || null, o.nodeKey || null, o.provider || null, o.model || null, o.tier || null, o.tokensIn ?? null, o.tokensOut ?? null, o.ms ?? null, o.ok ? 1 : 0, o.error || null, cost);
}
// 运行代际校验：取消或 skip/retry 换代后，旧执行器在途的模型调用结果一律丢弃、不再记账（台账 F-15）。
// 未传 generation（独立调用/测试）时只校验未取消。
const runAlive = (runId, generation) => {
  if (!runId) return true;
  const r = q1('SELECT status, generation FROM runs WHERE id=?', runId);
  if (!r || r.status === 'cancelled') return false;
  return generation == null || (r.generation || 0) === generation;
};
const cancelledErr = () => Object.assign(new Error('运行已取消'), { cancelled: true });

/**
 * 统一 LLM 调用。items 经上下文编译器按各模型窗口装配；userTpl 中的 {{INPUT}} 被替换。
 * 全链路失败抛错（由调用方决定是否转 Agent）。
 */
export async function llmCall({ runId, nodeKey, tier, system, userTpl, items, json = true, maxTokens = 2400, temperature = 0.3, onDelta, timeout, schema = null, generation, signal }) {
  // 假模型通道：settings.llm.fake 打开时直接返回构造好的结果，不联网、不计额度。
  // 用途：离线跑通 18 节点、复现「模型漏字段」等异常路径，而不消耗每日额度（台账 T-04）。
  const fakeMode = fakeModeOf(getSetting('llm.fake', false));
  if (fakeMode) {
    if (!runAlive(runId, generation)) throw cancelledErr();
    if (!json) return { ok: true, text: 'OK（fake）', data: null, usage: { in: 0, out: 0 }, ms: 0, provider: 'fake', model: 'fake-model', via: 'model', ledger: { budget: 0, used: 0, items: [], dropped: [], fake: true } };
    const data = fakeResult({ nodeKey, schema, mode: fakeMode });
    const text = JSON.stringify(data);
    logCall({ runId, nodeKey, provider: 'fake', model: 'fake-model', tier, tokensIn: 0, tokensOut: 0, ms: 0, ok: 1 });
    return { ok: true, text, data, usage: { in: 0, out: 0 }, ms: 0, provider: 'fake', model: 'fake-model', via: 'model', ledger: { budget: 0, used: 0, items: [], dropped: [], fake: true } };
  }
  // 预算熔断：日/月费用达到上限时在调用任何模型之前直接拒绝（错误带 budget 字段，pipeline 会按链路失败转 Agent）
  const budget = budgetStatus();
  if (budget.blocked) { const be = new Error('预算熔断：' + budget.reason + '（可在设置 → 成本预算调整上限或设为 0 关闭）'); be.budget = budget; throw be; }
  const chain = chainFor(tier); const errors = [];
  const compiledCache = new Map(); // 同一组 items/窗口在降级链多模型间复用编译结果（R8-P2-02）
  // 每个模型允许的原地重试次数（0 关闭）；默认 1 次
  const gatewayRetry = Math.max(0, Math.min(2, Number(getSetting('llm.gatewayRetry', 1)) || 0));
  for (const { provider, model } of chain) {
    if (!runAlive(runId, generation)) throw cancelledErr();
    const window = model.context_window || 128000;
    const compileKey = `${Math.max(1500, Math.floor(window - maxTokens - window * 0.1))}`;
    let compiled = compiledCache.get(compileKey);
    if (!compiled) { compiled = compile(items, window - maxTokens - window * 0.1); compiledCache.set(compileKey, compiled); }
    if (process.env.PAPERFLOW_DEBUG) console.error(`[llm] ${nodeKey} tier=${tier} model=${model.id} items=${items?.length ?? 'undefined'} window=${window} budget=${compiled.ledger.budget} ctxChars=${compiled.text.length} dropped=${compiled.ledger.dropped.length}`);
    // 必须用函数形式替换：正文（尤其 TeX）里的 $` $' $& $1 会被当作替换模式，篡改送入模型的原文
    const user = userTpl.replace(/\{\{INPUT\}\}/g, () => compiled.text);
    if (process.env.PAPERFLOW_DEBUG) console.error(`[llm]   → system=${system?.length ?? 0} user=${user.length} chars`);
    // 「一次请求 + JSON 解析」封成 attempt，便于对网关瞬时错误原地重试（见 TRANSIENT_RE 注释）
    const attempt = async () => {
      if (!runAlive(runId, generation) || signal?.aborted) throw cancelledErr();
      const r = await chat(provider, model.id, { system, user, json, maxTokens, temperature, onDelta, timeout, signal });
      let data = null;
      if (json) { data = parseJson(r.text); if (!data || typeof data !== 'object') { const s = String(r.text || ''); throw new Error(`输出不是合法 JSON（${s.length} 字符，尾部：${s.slice(-80).replace(/\s+/g, ' ')}）`); } }
      return { r, data };
    };
    try {
      let res;
      try { res = await attempt(); }
      catch (e) {
        if (e.cancelled) throw e;
        if (!TRANSIENT_RE.test(e.message) || gatewayRetry < 1) throw e;
        if (process.env.PAPERFLOW_DEBUG) console.error(`[llm]   ↻ 网关瞬时错误，${GATEWAY_RETRY_DELAY_MS}ms 后原地重试 ${model.id}：${String(e.message).slice(0, 80)}`);
        await sleep(GATEWAY_RETRY_DELAY_MS);
        res = await attempt();
      }
      // 在途调用返回时运行已取消/换代：不记账、不返回结果
      if (!runAlive(runId, generation)) throw cancelledErr();
      const { r, data } = res;
      logCall({ runId, nodeKey, provider: provider.name, model: model.id, tier: model.tier, tokensIn: r.tokensIn ?? tok(system + user), tokensOut: r.tokensOut ?? tok(r.text), ms: r.ms, ok: 1 });
      return { ok: true, text: r.text, data, usage: { in: r.tokensIn ?? tok(system + user), out: r.tokensOut ?? tok(r.text) }, ms: r.ms, provider: provider.name, model: model.id, via: 'model', ledger: compiled.ledger };
    } catch (e) {
      if (e.cancelled) throw e;
      if (!runAlive(runId, generation)) throw cancelledErr();
      errors.push(`${provider.name}/${model.id}: ${e.message}`);
      logCall({ runId, nodeKey, provider: provider.name, model: model.id, tier: model.tier, ms: 0, ok: 0, error: e.message });
    }
  }
  if (!runAlive(runId, generation)) throw cancelledErr();
  const err = new Error(`全部模型调用失败 → ${errors.join(' | ')}`); err.errors = errors; err.noModel = chain.length === 0;
  throw err;
}

// ---------- Agent 接管 ----------
export function agentBudget() { return +getSetting('agent.budgetTokens', 60000) || 60000; }

// 把 schema.limits 渲染成一句可执行的约束说明，让执行方在写的时候就对齐，而不是提交后被拒。
function limitLine(schema) {
  const lim = schema?.limits;
  if (!lim || typeof lim !== 'object') return '';
  const parts = Object.entries(lim).map(([f, s]) => {
    const t = typeof s === 'number' ? s : s.target;
    const m = typeof s === 'number' ? s : s.max;
    return m != null && m !== t ? `${f} 建议 ≤${t} 字、硬上限 ${m} 字` : `${f} ≤${m ?? t} 字`;
  });
  if (!parts.length) return '';
  return `\n长度上限（按字符数计，超出硬上限将被拒收）：${parts.join('；')}\n若需压缩，先删方法与实现细节，务必保留结论本身及其可信度限定（如「作者声称」「仅预印本」「未形式化」）。`;
}

// 输出要求文本（Agent 任务包与模型模式 prompt 共用同一份 schema 口径）：
// 模型模式此前漏传输出字段说明，模型返回的 JSON 缺 one_line/points/why → 校验全部拒收、速读 0 产出。
export function outputSpec(schema) {
  if (!schema || schema.type !== 'json') return '输出 Markdown 文本。';
  return `仅输出一个 JSON 对象（不要代码块包裹、不要多余文字），字段说明：\n${JSON.stringify(schema.fields || {}, null, 0)}${schema.required?.length ? `\n必填字段：${schema.required.join(', ')}` : ''}${limitLine(schema)}`;
}

export function renderInstruction({ title, paperTitle, nodeKey, system, contextText, schema }) {
  return [
    `# [PaperFlow · Agent 任务] ${title}`,
    `论文：《${paperTitle || '(未知)'}》 · 节点：${nodeKey}`,
    '',
    '> 该任务为自包含任务包：无需任何对话历史，所有输入材料已在下方按预算编译。',
    '',
    '## 系统指令', system, '',
    '## 输入材料', contextText, '',
    '## 输出要求',
    outputSpec(schema),
  ].join('\n');
}

export function validateResult(text, schema) {
  if (text == null || String(text).trim() === '') return { ok: false, error: '结果为空' };
  if (!schema || schema.type !== 'json') return { ok: true, data: { text: String(text) } };
  const data = parseJson(String(text));
  if (!data) return { ok: false, error: '结果不是合法的 JSON 对象' };
  const missing = (schema.required || []).filter(k => data[k] == null || data[k] === '');
  if (missing.length) return { ok: false, error: `缺少必填字段：${missing.join(', ')}`, data };
  // 长度硬约束：超过 max 直接拒收（status 仍为 pending，可改后重交），落在 target 与 max 之间只记 warning。
  const lim = checkLimits(data, schema);
  if (!lim.ok) return { ok: false, error: lim.error, data };
  return { ok: true, data, warnings: lim.warnings || [] };
}

export function createAgentTask({ runId, paperId, nodeKey, title, system, contextText, schema }) {
  const id = uid('at_');
  const instruction = renderInstruction({ title, paperTitle: q1('SELECT title FROM papers WHERE id=?', paperId)?.title, nodeKey, system, contextText, schema });
  // context 只存 system（输入材料已完整包含在 instruction 里）：此前 instruction + context 双份存 contextText，
  // agent_tasks 单条最大 ~190KB×2、全表 191MB（R8-P2-09）
  run('INSERT INTO agent_tasks(id,run_id,paper_id,node_key,title,instruction,context,schema,est_tokens,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    id, runId, paperId, nodeKey, title, instruction, S({ system }), S(schema), tok(instruction), 'pending', now());
  return id;
}

export async function submitAgentTask(id, resultText, reviewer = 'agent', opts = {}) {
  const t = q1('SELECT * FROM agent_tasks WHERE id=?', id);
  if (!t) throw Object.assign(new Error('任务不存在'), { status: 404 });
  if (t.status !== 'pending') throw Object.assign(new Error(`任务状态为 ${t.status}，不可提交`), { status: 409 });
  // 领取者归属校验（台账 F-13）：任务被 Agent 领取后，只有当前领取者（claimed_by 一致）能提交；
  // 旧领取者（租约过期被重发）与从未领取者一律 409。claimed_by 为空（未领取 / 迁移前旧任务）放行。
  const who = String(opts.agent || '').trim();
  if (t.claimed_by && String(t.claimed_by) !== who) throw Object.assign(new Error('任务已被其他 Agent 领取，只有当前领取者可以提交'), { status: 409 });
  const v = validateResult(resultText, J(t.schema));
  if (!v.ok) { run('UPDATE agent_tasks SET result=? WHERE id=?', S({ error: v.error }), id); throw Object.assign(new Error(`结果校验失败：${v.error}`), { status: 422 }); }
  run('UPDATE agent_tasks SET status=?, result=?, reviewer=?, done_at=? WHERE id=?', 'done', S({ text: String(resultText), data: v.data }), reviewer, now(), id);
  return { id, status: 'done', ...(v.warnings?.length ? { warnings: v.warnings } : {}) };
}

// 原子领取：Node 单线程 + 同步 SQLite，「选出 → 写入领取时间」两条语句之间不会穿插其他请求，等价于原子操作，
// 多个 Agent 并行也不会拿到同一任务。租约 LEASE_MS：领取者若中途掉线，租约到期后任务自动重新发放，不会卡死流水线。
// 状态保持 pending，等待逻辑不变。claimed_by 记录当前领取者身份（提交时校验，见 submitAgentTask）。
export const LEASE_MS = 20 * 60 * 1000;
export function claimNextAgentTask({ paperIds, agent } = {}) {
  const cutoff = new Date(Date.now() - LEASE_MS).toISOString();
  // paperIds：只在这些论文的任务里领取（外部 Agent 并行处理不同论文时互不干扰）
  const flt = paperIds?.length ? ` AND paper_id IN (${paperIds.map(() => '?').join(',')})` : ''; const fa = paperIds?.length ? paperIds : [];
  const pick = q1(`SELECT id, claimed_at AS old FROM agent_tasks WHERE status='pending' AND (claimed_at IS NULL OR claimed_at<?)${flt} ORDER BY (claimed_at IS NOT NULL), created_at LIMIT 1`, cutoff, ...fa);
  if (!pick) return null;
  const agentId = String(agent || '').trim().slice(0, 80) || `agent_${uid('').slice(1, 7)}${Math.random().toString(36).slice(2, 8)}`;
  run('UPDATE agent_tasks SET claimed_at=?, claimed_by=? WHERE id=?', now(), agentId, pick.id);
  const row = q1('SELECT * FROM agent_tasks WHERE id=?', pick.id);
  return { ...row, schema: J(row.schema), redispatched: !!pick.old };
}
export async function waitAgentTask(id, shouldAbort) {
  let interval = 1500;
  for (let i = 0; ; i++) {
    if (shouldAbort?.()) throw new Error('运行已取消');
    const t = q1('SELECT status, result FROM agent_tasks WHERE id=?', id);
    // 必须在错误信息里带上原始状态：引擎靠 /handed_over/ 识别「交还模型重试」，
    // 早先这里只抛「Agent 任务已结束」，导致交接后运行被直接判失败（2026-12-12 修）。
    if (t && t.status !== 'pending') { if (t.status !== 'done') throw new Error(`Agent 任务已${t.status === 'cancelled' ? '取消' : '结束'}（${t.status}）`); return J(t.result, {}); }
    // 长时间等待时逐步退避（前 15s 保持 1.5s 以便快速接手，之后降到最多 5s），减少空轮询（R8-P3）
    if (i >= 10) interval = Math.min(5000, interval + 500);
    await sleep(interval);
  }
}
