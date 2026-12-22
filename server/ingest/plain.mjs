// 纯文本材料 → 文档结构：集合仓库里的 README / 证明说明（Markdown）与 Lean 源文件既没有 PDF 也没有 TeX，
// 精读流水线需要一个同样形状的文档（sections / blocks / pages）才能复用后面的全部步骤。
import { sectionKind } from './pdf.mjs';

const stripMd = (s) => s
  .replace(/```[\s\S]*?```/g, (m) => { const n = m.split('\n').length - 2; return n > 14 ? `\n（代码块 ${n} 行，已省略）\n` : m.replace(/```[a-z]*\n?/g, '').trim(); })   // 构建命令等长代码块不参与精读
  .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
  .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  .replace(/<sup>([^<]*)<\/sup>/g, '^{$1}').replace(/<sub>([^<]*)<\/sub>/g, '_{$1}')
  .replace(/<[^>]+>/g, ' ')
  .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&')
  .replace(/^\s*\|.*\|\s*$/gm, (row) => /^[\s|:-]+$/.test(row) ? '' : row.replace(/^\s*\||\|\s*$|\s*\|\s*/g, ' · '))   // 表格行 → 以 · 分隔的文本行（分隔行丢弃）
  .replace(/^\s*[-*+]\s+/gm, '• ')
  .replace(/(\*\*|__|`)/g, '').replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,;:，。；：]|$)/g, '$1$2');

// Lean：许可证块与 import / set_option 等机器指令丢弃；模块文档（/-! … -/ 与 /-- … -/）是给人读的陈述；
// theorem / lemma / def 只保留到 := 之前的签名，证明体（后面的 tactic）丢弃——读者要的是"证明了什么"，不是一万行 tactic。
const LEAN_RE = /(^\/-!?[\s\S]*?-\/)|(^(?:noncomputable |private |protected |public )*(?:@\[[^\]\n]*\] *)*(?:theorem|lemma|def|abbrev|instance|example|proposition|corollary)\b[\s\S]*?:=)|(^(?:structure|class)\b[\s\S]*?\bwhere\b)|(\n\/-[\s\S]*?-\/)/gm;
const uncomment = (s) => s.replace(/^\/-!?/, '').replace(/\s*-\/$/, '').split('\n').map(l => l.replace(/^\s*(lean|text)>\s?/, '')).join('\n').trim();
const oneLine = (s) => s.replace(/\bwhere$/, '').replace(/:=$/, '').replace(/\s*\n\s*/g, ' ').replace(/\s+/g, ' ').trim();
function leanToText(src) {
  src = src.replace(new RegExp('(^|\\n)/-[\\s\\S]*?-/(?=\\s*(\\n|$))', 'g'), (m) => /licen[sc]ed under|copyright/i.test(m) ? '' : m);   // 任意位置的许可证块都丢弃（个别文件许可证前还有别的注释）
  src = src.split('\n').filter(l => !/^(import |set_option |open |namespace |end |universe |omit |noncomputable section|section\b)/.test(l)).join('\n');
  const out = []; let m;
  while ((m = LEAN_RE.exec(src))) {
    if (m[1]) out.push(uncomment(m[1]));
    else if (m[2]) out.push('【定理陈述】' + oneLine(m[2]));
    else if (m[3]) out.push('【定义】' + oneLine(m[3]));
    else if (m[4] && m[4].length >= 140) out.push(uncomment(m[4].trim()));
  }
  return out.join('\n\n');
}

// 从 Lean 源文件里抽"这道题是什么、证了什么"。AlphaProof Nexus / 形式化项目的文件里，文件最后一个顶层定理就是主结果：
// statement  = 主结果的可读陈述，依次尝试：① 主定理紧邻其上的文档注释 / 块注释；
//              ② theorem P1 : ProblemP1 这类"题目定义"上的文档注释；
//              ③ 题目背景——当主定理只是 target_theorem : answer(…) 这类占位形式（formal-conjectures 风格）；
//              ④ 都没有则取主定理签名。
// background = 题目背景（原问题的非形式描述：带 Problem / Conjecture 字样的块注释、带一级标题的注释，或最后一个块注释），
// heading = 其中的一级标题。EVOLVE 标记清除掉。
export function leanStatement(src) {
  const flat = (s) => s.replace(/--\s*EVOLVE-(?:VALUE-(?:START|END)|BLOCK-(?:START|END))\s*/g, '').replace(/\s*EVOLVE-VALUE-\w+\s*/g, '').replace(/\s+/g, ' ').trim();
  const clean = (s) => flat(uncomment(s));
  const decls = [...src.matchAll(/^(?:noncomputable |private |protected )*(?:theorem|lemma)\s+([^\n:=]+)[\s\S]*?:=/gm)];
  const last = decls[decls.length - 1];
  const signature = last ? flat(oneLine(last[0])) : null;
  let statement = null;
  if (last) {
    // ① 主定理紧邻其上的注释块——内容里不能再出现 "-/"，否则会从文件开头的许可证一路匹配到最后一个 "-/"
    const d = /(^|\n)(\/--?(?:(?!-\/)[\s\S])*?-\/)[ \t]*$/.exec(src.slice(0, last.index).trimEnd());
    if (d && clean(d[2]).length >= 40) statement = clean(d[2]);
    // ② theorem P1 : ProblemP1 / theorem P8 : ∀ r, ProblemP8 r —— "题目定义"上的文档注释才是题目陈述
    const ref = /^theorem\s+\S+[\s\S]{0,60}?\b(Problem\w*)\b/.exec(last[0]);
    if (!statement && ref) {
      const re = new RegExp('^/--((?:(?!-\\/)[\\s\\S])*?)-/\\s*\\n(?:noncomputable |private |protected )*(?:def|abbrev)\\s+' + ref[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'm');
      const dd = re.exec(src); if (dd) statement = clean(dd[1]);
    }
  }
  // 注释块：/-- … -/ 是挂在声明上的文档注释（isDoc），/- … -/ 与 /-! … -/ 是说明性块注释
  const comments = [...src.matchAll(/^\/(--|(-!)?)([\s\S]*?)\s*-\/\s*$/gm)].filter(m => m[3].trim().length >= 60 && !/licen[sc]ed under|copyright/i.test(m[3]))
    .map(m => ({ isDoc: m[1] === '--', raw: m[3], text: flat(m[3]) }));
  const blocks = comments.filter(c => !c.isDoc); const words = (c) => /\*\*Problem|^# |conjecture|open problem|problem/i.test(c.text);
  // 题目背景只认"看起来是题面"的块注释：含 Problem / Conjecture 字样且够长，或带一级标题。formal-conjectures 风格的文件
  // （Erdős / OEIS）里根本没有题面，不能把某个辅助定义的注释片段当成题目——那种情况只展示 Lean 主定理本身。
  const bg = blocks.find(c => words(c) && c.text.length >= 100) || comments.find(c => /^# |\*\*Problem/.test(c.text)) || null;
  const background = bg ? bg.text.slice(0, 1500) : null;
  const heading = bg ? ((/^# ([^\n]+)/m.exec(bg.raw) || [null, null])[1] || '').trim().slice(0, 120) || null : null;
  // ③ 主定理只是占位形式且找不到更可读的陈述时，题目陈述取题目背景
  if (!statement && background && /:\s*answer\(|^theorem target_theorem/.test(signature)) statement = background;
  return { statement: statement ? statement.slice(0, 1500) : signature, background, heading, signature, declarations: decls.length };
}

// lang: 'md' | 'txt' | 'lean'
export function plainToDocument(text, { title, lang = 'md' } = {}) {
  const src = String(text || '');
  const sections = [{ id: 's0', title: title || '说明文档', kind: 'front', level: 0, page: null }];
  const blocks = []; let sec = sections[0]; let n = 0;
  const push = (t) => { t = t.replace(/[ \t]+\n/g, '\n').trim(); if (t.length < 2) return; blocks.push({ id: 'b' + blocks.length, page: null, section: sec.id, text: t }); };
  if (lang === 'lean') { sections[0].title = 'Lean 定理陈述与模块说明'; for (const para of leanToText(src).split(/\n{2,}/)) push(para); }
  else {
    for (const para of stripMd(src).split(/\n{2,}/)) {
      const h = /^(#{1,5})\s+(.+)$/.exec(para.trim());
      if (h && !h[0].includes('\n')) { n++; sec = { id: 's' + n, title: h[2].replace(/\s+/g, ' ').trim(), kind: sectionKind(h[2]), level: h[1].length, page: null }; sections.push(sec); continue; }
      push(para);
    }
  }
  const chars = blocks.map(b => b.text).join('').length;
  return { source: lang === 'lean' ? 'lean' : 'text', sections, blocks, figures: [], pages: [], meta: { title: title || null },
    stats: { pages: null, chars, tokens: Math.ceil(chars / 3.2), sections: sections.length, figures: 0, empty: chars < 200 } };
}
