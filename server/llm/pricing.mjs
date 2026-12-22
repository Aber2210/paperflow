// 成本计价与预算判定（R4-6）：纯函数模块，便于离线单测。
// 设置项 llm.pricing（USD / 1M tokens）：键优先匹配 `provider/model`，其次 `model`，最后 `default`；
// 未配置或非法值按 0 计价（不阻塞调用）。llm.dailyBudgetUsd / llm.monthlyBudgetUsd 为 0 表示不限。
export const DEFAULT_PRICING = { default: { in: 0, out: 0 } };

const num = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? n : 0; };
const cleanEntry = (e) => ({ in: num(e?.in ?? e?.input ?? e?.prompt), out: num(e?.out ?? e?.output ?? e?.completion) });

export function normalizePricing(raw) {
  let obj = raw;
  if (typeof obj === 'string') { try { obj = JSON.parse(obj); } catch { obj = null; } }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { ...DEFAULT_PRICING };
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v && typeof v === 'object') out[String(k)] = cleanEntry(v);
  if (!out.default) out.default = { in: 0, out: 0 };
  return out;
}

export function priceFor(pricing, provider, model) {
  const p = pricing && typeof pricing === 'object' ? pricing : DEFAULT_PRICING;
  const prov = String(provider || ''), mod = String(model || '');
  if (prov && mod && p[`${prov}/${mod}`]) return cleanEntry(p[`${prov}/${mod}`]);
  if (mod && p[mod]) return cleanEntry(p[mod]);
  return cleanEntry(p.default || { in: 0, out: 0 });
}

export function costOf(pricing, provider, model, tokensIn, tokensOut) {
  const price = priceFor(pricing, provider, model);
  const raw = (num(tokensIn) * price.in + num(tokensOut) * price.out) / 1e6;
  return +raw.toFixed(6);
}

export function budgetCheck({ dailyCost = 0, monthlyCost = 0, dailyLimit = 0, monthlyLimit = 0 } = {}) {
  const d = num(dailyLimit), m = num(monthlyLimit);
  const overD = d > 0 && num(dailyCost) >= d;
  const overM = m > 0 && num(monthlyCost) >= m;
  const reason = overD ? `日预算已用尽（今日 $${num(dailyCost).toFixed(4)} / 上限 $${d.toFixed(4)}）` : overM ? `月预算已用尽（本月 $${num(monthlyCost).toFixed(4)} / 上限 $${m.toFixed(4)}）` : null;
  return { blocked: overD || overM, reason };
}
