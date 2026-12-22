// 上下文编译器：令牌估算 · BM25 检索 · 分片 · 预算化装配（输出"上下文账本"，绝不静默截断）
export const CHARS_PER_TOKEN = 3.4;      // 非 CJK 字符 / token
export const CJK_WEIGHT = 1.1;          // 每个 CJK 字符 ≈ token

export function tok(s) {
  s = String(s || '');
  let cjk = 0, other = 0;
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if ((c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef)) cjk++; else other++; }
  return Math.ceil(cjk * CJK_WEIGHT + other / CHARS_PER_TOKEN);
}
export function cut(s, maxTokens) {
  s = String(s || ''); let cjk = 0, other = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i); const isCjk = (c >= 0x2e80 && c <= 0x9fff) || (c >= 0xac00 && c <= 0xd7af) || (c >= 0xf900 && c <= 0xfaff) || (c >= 0xff00 && c <= 0xffef);
    if (isCjk) cjk++; else other++;
    if (cjk * CJK_WEIGHT + other / CHARS_PER_TOKEN > maxTokens) return s.slice(0, Math.max(1, i - 1)).replace(/\s+\S*$/, '') + ' …';
  }
  return s;
}

// ---------- BM25 ----------
const norm = (s) => String(s || '').toLowerCase().replace(/https?:\/\/\S+/g, ' ').replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
const STOP = new Set('the a an of and or to in for on with by is are was were be been this that these those we our their its it as at from into not no than then which where when what how if such can may might using used use via per each both between within based on'.split(' '));
export function tokenize(s) {
  const out = [];
  for (const w of norm(s).split(' ')) {
    if (!w) continue;
    if (/^[\u4e00-\u9fff]+$/.test(w)) { for (let i = 0; i < w.length - 1; i++) out.push(w.slice(i, i + 2)); if (w.length === 1) out.push(w); }
    else if (!STOP.has(w) && w.length > 1) out.push(w);
  }
  return out;
}
export class BM25 {
  constructor(docs) {
    this.docs = docs; this.k1 = 1.2; this.b = 0.75;
    this.tf = []; this.len = []; this.df = new Map();
    this.docs.forEach((d, i) => { const t = tokenize(d.text); const m = new Map(); for (const w of t) m.set(w, (m.get(w) || 0) + 1); this.tf.push(m); this.len.push(t.length); for (const w of m.keys()) this.df.set(w, (this.df.get(w) || 0) + 1); });
    this.avg = this.len.length ? this.len.reduce((a, b) => a + b, 0) / this.len.length : 1; this.N = this.docs.length || 1;
  }
  search(query, k = 6) {
    const q = tokenize(query); const score = new Map();
    for (const w of new Set(q)) {
      const n = this.df.get(w); if (!n) continue;
      const idf = Math.log(1 + (this.N - n + 0.5) / (n + 0.5));
      this.tf.forEach((m, i) => { const f = m.get(w); if (!f) return; const s = idf * f * (this.k1 + 1) / (f + this.k1 * (1 - this.b + this.b * this.len[i] / this.avg)); score.set(i, (score.get(i) || 0) + s); });
    }
    return [...score.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([i, s]) => ({ ...this.docs[i], score: +s.toFixed(3) }));
  }
}

// ---------- 分片 ----------
export function chunkBlocks(blocks, { target = 2200, max = 3200 } = {}) {
  const chunks = []; let cur = null;
  const flush = () => { if (cur) { chunks.push(cur); cur = null; } };
  for (const b of blocks) {
    let text = b.text;
    if (tok(text) > max) { // 超长单块按句切分
      const sentences = text.match(/[^.!?。！？]+[.!?。！?]+["”)]?\s*|\S+$/g) || [text];
      text = '';
      let piece = '';
      for (const s of sentences) { if (tok(piece + s) > max) { text += piece + '\n[…]\n'; piece = ''; } piece += s; }
      text += piece;
    }
    if (cur && (cur.tokens + tok(text) > target || (b.section !== cur.section && cur.tokens > target * 0.6))) flush();
    if (!cur) cur = { id: 'c' + chunks.length, section: b.section, page: b.page, pages: new Set(), tokens: 0, parts: [], nBlocks: 0 };
    cur.parts.push({ page: b.page, text }); cur.tokens += tok(text); if (b.page) cur.pages.add(b.page); cur.nBlocks++;
  }
  flush();
  for (const c of chunks) { c.pages = [...c.pages].sort((a, b) => a - b); c.tokenCount = c.tokens; c.text = c.parts.map(p => p.text).join('\n\n'); }
  return chunks;
}

// ---------- 预算化装配 ----------
// items: [{ key, title, priority(1 必须 > 2 重要 > 3 可选), relevance, text, softCap, hardCap }]
export function compile(items, budget) {
  budget = Math.max(1500, Math.floor(budget || 32000));
  const ledger = { budget, used: 0, items: [], dropped: [] };
  const sorted = [...items].sort((a, b) => (a.priority ?? 2) - (b.priority ?? 2) || (b.relevance || 0) - (a.relevance || 0));
  const plan = [];
  let remaining = budget - tok(sorted.map(i => `## ${i.title || i.key}\n`).join('')) - 40;
  for (const it of sorted) {
    const full = tok(it.text); const soft = Math.min(it.softCap || full, it.hardCap || Infinity);
    let take = Math.min(full, soft);
    if (take > remaining) { if (it.priority === 1) take = Math.max(Math.floor(remaining * 0.6), 200); else { ledger.dropped.push(it.key); continue; } }
    plan.push({ it, take }); remaining -= take;
  }
  // 第二轮：用剩余预算扩展被软上限截断的项
  for (const p of plan) {
    if (remaining <= 0) break;
    const full = tok(p.it.text), hard = p.it.hardCap || Infinity;
    if (p.take < Math.min(full, hard)) { const extra = Math.min(full, hard) - p.take; const add = Math.min(extra, Math.floor(remaining * 0.5)); p.take += add; remaining -= add; }
  }
  const sections = [];
  for (const p of plan) {
    const text = tok(p.it.text) > p.take ? cut(p.it.text, p.take) : p.it.text;
    const t = tok(text);
    sections.push(`## ${p.it.title || p.it.key}\n${text}`);
    ledger.items.push({ key: p.it.key, title: p.it.title, tokens: t, of: full(p.it), truncated: t < full(p.it) });
    ledger.used += t;
  }
  return { text: sections.join('\n\n'), ledger };
}
const full = (it) => tok(it.text);

// ---------- 证据页码 ----------
export function findPage(pages, quote, from = 0) {
  if (!pages?.length || !quote) return null;
  const norm2 = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, ' ').trim();
  const nq = norm2(quote).slice(0, 80); if (nq.length < 12) return null;
  const order = [...Array(pages.length).keys()].sort((a, b) => (a >= from ? a : a + pages.length) - (b >= from ? b : b + pages.length));
  for (const i of order) if (norm2(pages[i]).includes(nq)) return i + 1;
  const short = nq.slice(0, 30);
  for (const i of order) if (norm2(pages[i]).includes(short)) return i + 1;
  return null;
}
export function pageRefs(markdown) {
  const out = new Set();
  for (const m of String(markdown || '').matchAll(/(?:p\.|pp\.|第)\s*(\d{1,3})\s*[-–~]?\s*(\d{0,3})\s*(?:页|page)?/gi)) { const a = +m[1]; if (a) out.add(a); if (m[2]) out.add(+m[2]); }
  return [...out].sort((a, b) => a - b);
}
