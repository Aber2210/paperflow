// TeX 源码解析：单文件 / zip / tar.gz(arXiv e-print) → 章节精确切分的文档模型
import { gunzipSync } from 'node:zlib';
import { unzipSync } from 'fflate';
import { sectionKind } from './pdf.mjs';

function untar(buf) {
  const out = {}; let off = 0;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every(b => b === 0)) break;
    // 条目名统一为正斜杠（防 Windows 风格反斜杠导致路径判断错位/混淆，台账 BL-34 S-6）
    const name = h.subarray(0, 100).toString('utf8').replace(/\0.*$/, '').replace(/\\/g, '/').replace(/^\.\//, '');
    const size = parseInt(h.subarray(124, 136).toString('utf8').replace(/\0.*$/, '').trim(), 8) || 0;
    const type = String.fromCharCode(h[156] || 48);
    if (type === '0' || type === '\0') out[name] = buf.subarray(off + 512, off + 512 + size);
    off += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

// 解压体积上限：与 GitHub 快照（github.mjs 的 MAX_UNPACKED）同一类防护。
// 此前只给快照那条路加了上限，上传 / arXiv e-print 这两条路仍是裸 unzipSync / gunzipSync —— 
// 一个几十 MB 的 zip 可以解出几十 GB 打爆内存（台账 S-07 的漏网点）。
const MAX_UNPACKED = 400 * 1024 * 1024;
const MAX_ONE_FILE = 64 * 1024 * 1024;
function safeUnzip(buf, maxTotal = MAX_UNPACKED) {
  let total = 0, over = false;
  const files = unzipSync(new Uint8Array(buf), {
    filter: (f) => {
      if (over) return false;
      const sz = f.originalSize || 0;
      if (sz > MAX_ONE_FILE || total + sz > maxTotal) { over = true; return false; }
      total += sz; return true;
    },
  });
  if (over) throw new Error(`源码包解压后超过上限（单文件 ${MAX_ONE_FILE / 1048576}MB / 合计 ${maxTotal / 1048576}MB）`);
  return files;
}

// maxUnpacked 可显式传入（用于单测以较小上限验证拦截，避免真的构造 400MB 明文）
export function unpackSource(buf, filename = '', maxUnpacked = MAX_UNPACKED) {
  const name = filename.toLowerCase();
  const b = buf.subarray(0, 5);
  if (b[0] === 0x50 && b[1] === 0x4b) return { files: safeUnzip(buf, maxUnpacked), container: 'zip' };
  const isGz = b[0] === 0x1f && b[1] === 0x8b;
  const raw = isGz ? gunzipSync(buf, { maxOutputLength: maxUnpacked }) : buf;
  if (raw.length > 262 && raw[257] === 0x75 && raw[258] === 0x73 && raw[259] === 0x74 && raw[260] === 0x61) return { files: untar(raw), container: isGz ? 'tar.gz' : 'tar' };
  if (/\.tex$/.test(name) || !isGz) return { files: { 'main.tex': raw }, container: isGz ? 'tex.gz' : 'tex' };
  throw new Error('无法识别的 TeX 源码包格式');
}

const KEEP = new Set(['textbf', 'textit', 'emph', 'texttt', 'textsc', 'underline', 'textrm', 'textsf', 'mbox', 'text', 'textnormal', 'text', 'mathrm', 'mathbf', 'mathit', 'mathsf', 'operatorname', 'boldsymbol', 'bm', 'textsuperscript', 'textsubscript', 'caption', 'captionof', 'title', 'author', 'section', 'subsection', 'subsubsection', 'paragraph', 'subparagraph', 'chapter', 'parbox', 'resizebox']);
const DROP_ARG = new Set(['label', 'includegraphics', 'setlength', 'vspace', 'hspace', 'usepackage', 'documentclass', 'bibliographystyle', 'pagestyle', 'thispagestyle', 'geometry', 'date', 'thanks', 'definecolor', 'color', 'pagecolor', 'linespread', 'setcounter', 'addtolinespread', 'baselineskip', 'floatsep', 'abovecaptionskip', 'belowcaptionskip', 'captionsetup', 'graphicspath', 'numberwithin', 'nocite', 'bibliography', 'printbibliography', 'addbibresource', 'vskip', 'hfill', 'rule', 'phantom', 'hphantom', 'vphantom', 'hspace*', 'vspace*', 'pagenumbering', 'setstretch', 'captionwidth', 'setbeamertemplate', 'setbeamercolor', 'usetikzlibrary', 'tikzset', 'caption', 'captionof', 'cite', 'citep', 'citet', 'ref', 'eqref', 'autoref', 'cref', 'Cref', 'pageref', 'include', 'input', 'bibliography', 'hyphenation', 'DeclareMathOperator', 'newcolumntype', 'arraystretch', 'columnwidth', 'textwidth', 'parindent', 'parskip']);
const FLAT = new Set(['item', 'newline', 'par', 'clearpage', 'newpage', 'centering', 'small', 'normalsize', 'large', 'Large', 'footnotesize', 'scriptsize', 'noindent', 'toprule', 'midrule', 'bottomrule', 'hline', 'topcaption', 'linewidth', 'columnwidth', 'textwidth', 'hfill', 'vfill', 'bigskip', 'medskip', 'smallskip', 'captionsetup', 'centering', 'raggedright', 'raggedleft', 'linewidth', 'strut', 'protect', 'relax', 'fontsize', 'selectfont', 'bfseries', 'mdseries', 'itshape', 'rmfamily', 'sffamily', 'ttfamily', 'scshape', 'upshape', 'arraystretch', 'pause', 'medskip', 'bigskip']);
const LIST_ENV = new Set(['itemize', 'enumerate', 'description', 'inparaitem', 'compactitem', 'itemsep']);

// 匹配配对花括号（支持嵌套与 \{ 转义）
function matchBrace(s, i) {
  let d = 0;
  for (let k = i; k < s.length; k++) {
    if (s[k] === '\\') { k++; continue; }
    if (s[k] === '{') d++;
    else if (s[k] === '}') { d--; if (d === 0) return k; }
  }
  return -1;
}
const readArg = (s, i) => { while (s[i] === ' ') i++; if (s[i] !== '{') return [null, i]; const e = matchBrace(s, i); return e < 0 ? [null, i] : [s.slice(i + 1, e), e + 1]; };

// 数学命令 → Unicode（避免 \sqrt、\alpha、d_k 等符号在纯文本抽取时丢失）
const SYM = { alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', omicron: 'ο', pi: 'π', varpi: 'ϖ', rho: 'ρ', varrho: 'ϱ', sigma: 'σ', varsigma: 'ς', tau: 'τ', upsilon: 'υ', phi: 'ϕ', varphi: 'φ', chi: 'χ', psi: 'ψ', omega: 'ω', Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Upsilon: 'Υ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω', sqrt: '√', pm: '±', mp: '∓', times: '×', cdot: '·', div: '÷', leq: '≤', le: '≤', geq: '≥', ge: '≥', neq: '≠', ne: '≠', approx: '≈', sim: '∼', simeq: '≃', cong: '≅', equiv: '≡', propto: '∝', infty: '∞', partial: '∂', nabla: '∇', in: '∈', notin: '∉', ni: '∋', subset: '⊂', supset: '⊃', subseteq: '⊆', supseteq: '⊇', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃', nexists: '∄', neg: '¬', lnot: '¬', land: '∧', wedge: '∧', lor: '∨', vee: '∨', sum: 'Σ', prod: 'Π', int: '∫', iint: '∬', oint: '∮', langle: '⟨', rangle: '⟩', lfloor: '⌊', rfloor: '⌋', lceil: '⌈', rceil: '⌉', lbrace: '{', rbrace: '}', ldots: '…', cdots: '⋯', vdots: '⋮', ddots: '⋱', dots: '…', to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔', Leftrightarrow: '⇔', mapsto: '↦', longmapsto: '⟼', hookrightarrow: '↪', uparrow: '↑', downarrow: '↓', star: '⋆', circ: '∘', bullet: '•', oplus: '⊕', otimes: '⊗', odot: '⊙',ominus: '⊖', ell: 'ℓ', hbar: 'ℏ', deg: '°', prime: '′', angle: '∠', perp: '⊥', parallel: '∥', mid: '|', vert: '|', lVert: '‖', rVert: '‖', lvert: '|', rvert: '|', nmid: '∤', setminus: '∖', smallsetminus: '∖', wr: '≀', amalg: '⨿', bigint: '∫', ast: '∗', sset: '⋆', top: '⊤', bot: '⊥', vdash: '⊢', dashv: '⊣', models: '⊨', implies: '⟹', impliedby: '⟸', iff: '⟺', therefore: '∴', colon: ':', dotsb: '⋯', dotsc: '⋯', dotsi: '⋯', dotsm: '⋯', dotso: '…', Thick: '‖', imath: 'ı', jmath: 'ȷ', Triangle: '△', square: '□', blacksquare: '■',Diamond: '◇', lozenge: '◊', flat: '♭', natural: '♮', sharp: '♯', clubsuit: '♣', diamondsuit: '♦', heartsuit: '♥', spadesuit: '♠' };
const MATH_ACCENT = new Set(['hat', 'widehat', 'bar', 'overline', 'tilde', 'widetilde', 'vec', 'dot', 'ddot', 'breve', 'check', 'acute', 'grave', 'mathring', 'underbrace', 'overbrace', 'underbracket', 'overbracket', 'hat']);
const MATH_FONT = new Set(['mathbb', 'mathds', 'mathcal', 'mathscr', 'mathfrak', 'mathtt', 'boldsymbol', 'bm']);
const BLACKBOARD = { R: 'ℝ', N: 'ℕ', Z: 'ℤ', Q: 'ℚ', C: 'ℂ', P: 'ℙ', H: 'ℍ', F: '𝔽', E: '𝔼', 1: '𝟙' };

export function stripCommands(src) {
  let out = ''; let i = 0;
  while (i < src.length) {
    const c = src[i];
    if (c !== '\\') { out += c; i++; continue; }
    const m = /^\\([a-zA-Z]+)\*?/.exec(src.slice(i));
    if (!m) {
      const nx = src[i + 1];
      if (nx === '{' || nx === '}') { out += nx; i += 2; continue; }
      if ('%&_#$'.includes(nx)) { out += nx; i += 2; continue; }
      if (nx === '\\') { out += '\n'; i += 2; continue; }
      if (nx === ',') { out += ' '; i += 2; continue; }
      i += 2; continue;
    }
    const name = m[1]; let j = i + m[0].length;
    if (/^(sub)*section$/.test(name) || /^(chapter|paragraph|subparagraph)$/.test(name)) {
      const [t, nj] = readArg(src, j); if (t != null) { const level = name === 'section' || name === 'chapter' ? 1 : name === 'subsection' || name === 'paragraph' ? 2 : 3; out += `\n\n\n@@H${level}@@${stripCommands(t)}\n`; j = nj; }
      i = j; continue;
    }
    while (src[j] === ' ') j++;
    if (src[j] === '[') { const e = matchBracket(src, j); j = e < 0 ? j : e + 1; }
    if (KEEP.has(name)) { const [a, nj] = readArg(src, j); if (a != null) { out += stripCommands(a); j = nj; } i = j; continue; }
    if (name === 'href') { const [u, nj] = readArg(src, j); let k = nj; const [a, nk] = readArg(src, k); if (a != null) { out += stripCommands(a); k = nk; } i = k; continue; }
    if (name === 'footnote') { const [a, nj] = readArg(src, j); if (a != null) { out += ' (脚注: ' + stripCommands(a) + ')'; j = nj; } i = j; continue; }
    if (/^(d?|t)?frac$/.test(name)) { const [a, nj] = readArg(src, j); const [b, nk] = a != null ? readArg(src, nj) : [null, nj]; if (a != null && b != null) { out += `(${stripCommands(a)})/(${stripCommands(b)})`; j = nk; } i = j; continue; }
    if (MATH_ACCENT.has(name)) { const [a, nj] = readArg(src, j); if (a != null) { out += stripCommands(a); j = nj; } i = j; continue; }
    if (MATH_FONT.has(name)) { const [a, nj] = readArg(src, j); if (a != null) { const t = stripCommands(a); out += (name === 'mathbb' || name === 'mathds') && BLACKBOARD[a.trim()] ? BLACKBOARD[a.trim()] : t; j = nj; } i = j; continue; }
    if (/^(left|right|big|Big|bigg|Bigg|bigl|bigr|Bigl|Bigr|biggl|biggr)(l|r)?$/.test(name)) { i = j; continue; }
    if (name === 'quad' || name === 'qquad') { out += ' '; i = j; continue; }
    if (SYM[name]) { out += SYM[name]; i = j; continue; }
    if (name === 'item') { out += '\n• '; i = j; continue; }
    if (DROP_ARG.has(name)) {
      const [a, nj] = readArg(src, j);
      if (a != null) { if (/^(cite|citep|citet|footnotetext|nocite)$/.test(name)) out += ' [引用]'; j = nj; }
      i = j; continue;
    }
    if (name === 'begin' || name === 'end') {
      const [env, nj] = readArg(src, j); j = nj;
      if (env) {
        if (name === 'begin' && env === 'abstract') { out += '\n\n\n@@H1@@Abstract\n'; i = j; continue; }
        if (name === 'begin' && /^(keywords|keyword)$/.test(env)) { out += '\n\nKeywords: '; i = j; continue; }
        if (LIST_ENV.has(env)) out += '\n';
        else if (/^(table|tabular|tabularx|array)$/.test(env)) out += '\n';
        else if (/^(figure|wrapfigure|subfigure|minipage)$/.test(env)) out += '\n';
        else if (/^(equation|align|gather|eqnarray|multline|displaymath|split)$/.test(env)) out += '\n  ';
        else out += '\n';
        if (j < src.length && src[j] === '{' && /^(tabular|tabularx|array|tabu)$/.test(env)) { const e = matchBrace(src, j); j = e < 0 ? j : e + 1; }
        // 浮动体位置参数 [t] / [!tb] / [htbp]：紧跟环境名之后，丢弃（否则残留 "[!t]" 进入正文）
        while (j < src.length && src[j] === '[') { const e = matchBracket(src, j); if (e < 0) break; j = e + 1; }
      }
      i = j; continue;
    }
    if (name === 'multicolumn') { for (let k = 0; k < 3; k++) { const [a, nj] = readArg(src, j); if (a == null) break; j = nj; if (k === 2) out += stripCommands(a); } i = j; continue; }
    if (FLAT.has(name)) { out += '\n'; i = j; continue; }
    // 未知命令：仅丢弃命令名本身（保留后续参数作为文本）
    i = i + m[0].length; continue;
  }
  return out;
}
function matchBracket(s, i) { let d = 0; for (let k = i; k < s.length; k++) { if (s[k] === '\\') { k++; continue; } if (s[k] === '[') d++; else if (s[k] === ']') { d--; if (d === 0) return k; } } return -1; }

function cleanText(s) {
  for (let k = 0; k < 3; k++) s = s.replace(/([_^])\{([^{}]*)\}/g, '$1$2');   // d_{model} → d_model
  // 兜底清理：浮动体位置参数、纯列格式串（如 {lrr}、{@{}l@{}}）、表格行尾命令
  s = s.replace(/\[\s*!?[htbpH]{1,4}\s*\]/g, ' ')
    .replace(/\{[lcrXspmb|@!*>=\s\\{}]*\}/g, m => (/[|@]/.test(m) || (m.match(/[lcr]/g) || []).length >= 3) ? ' ' : m)   // 仅当整组只含列格式字符且明显是列说明（含 |/@ 或 ≥3 个列字母）才删
    .replace(/\\hline|\\cline\{[^}]*\}|\\toprule|\\midrule|\\bottomrule/g, ' ');
  return s.replace(/\\\\/g, '\n').replace(/~/g, ' ').replace(/\\,/g, ' ').replace(/\$/g, '').replace(/[{}]/g, '').replace(/[ \t]+/g, ' ').replace(/\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export function texToDocument(files, filename) {
  const names = Object.keys(files);
  // 主文件只认 .tex，且 \documentclass 必须出现在非注释行（.sty 里的注释行曾导致误判）
  const texFiles = names.filter(n => /\.tex$/i.test(n));
  const head = (n) => Buffer.from(files[n]).subarray(0, 6000).toString('utf8').split('\n').filter(l => !/^\s*%/.test(l)).join('\n');
  const isRoot = (n) => /\\document(class|style)\b/.test(head(n));
  let main = texFiles.find(n => /main\.tex$/i.test(n) && isRoot(n))
    || texFiles.find(n => isRoot(n) && /^(main|paper|ms|root|output|article|[\w]*arxiv[\w]*|manuscript)\.tex$/i.test(n.split('/').pop()))
    || texFiles.find(n => isRoot(n))
    || texFiles.find(n => /\\begin\{document\}/.test(head(n)))
    || texFiles.find(n => /^(main|paper|ms|root|output|article)\.tex$/i.test(n.split('/').pop()))
    || texFiles[0];
  if (!main) throw new Error('压缩包中未找到 .tex 主文件');
  const read = (n) => Buffer.from(files[n]).toString('utf8');
  let src = read(main);
  const macros = {};
  for (const n of names) if (/\.tex$/i.test(n)) {
    const t = read(n);
    for (const m of t.matchAll(/\\(?:re)?newcommand\{\\([a-zA-Z]+)\}(?:\[(\d)\])?\{((?:[^{}]|\{[^{}]*\})*)\}/g)) if (!m[2]) macros[m[1]] = m[3];
  }
  const depth = { v: 0 };
  const expandInputs = (s, from) => {
    if (depth.v++ > 60) return s;
    return s.replace(/\\(?:input|include)\{([^}]+)\}/g, (_, f) => {
      const base = f.replace(/\.tex$/i, '') + '.tex';
      const dir = from.includes('/') ? from.slice(0, from.lastIndexOf('/') + 1) : '';
      const cand = [f, base, dir + base, main.split('/').slice(0, -1).join('/') + '/' + base].filter(Boolean);
      const hit = cand.find(c => files[c]) || names.find(n => n.endsWith('/' + base));
      return hit ? expandInputs(read(hit), hit) : '';
    });
  };
  src = expandInputs(src, main);
  src = src.replace(/\\(?:re)?newcommand\{\\[a-zA-Z]+\}(?:\[\d\])?\{(?:[^{}]|\{[^{}]*\})*\}/g, '');
  // 宏展开：key 需转义正则元字符；用函数替换避免展开值里的 `$&` / `$1` 被当作替换模式
  for (const [k, v] of Object.entries(macros)) src = src.replace(new RegExp('\\\\' + k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\b', 'g'), () => v);
  src = src.replace(/(^|[^\\])%[^\n]*/g, '$1');
  src = src.replace(/\\begin\{(verbatim|lstlisting|minted|Verbatim|alltt)\}[\s\S]*?\\end\{\1\}/g, '\n');
  src = src.replace(/\\begin\{preview\}[\s\S]*?\\end\{preview\}/g, '');

  const preambleEnd = src.indexOf('\\begin{document}');
  const preTitle = preambleEnd >= 0 ? src.slice(preambleEnd) : src;
  // 标题/作者：在裁剪导言区之前提取（\title 通常位于导言区；兼容 \icmltitle 等模板别名）
  const alias = { title: ['title', 'icmltitle', 'neuripstitle', 'NeurIPStitle', 'titlerunning'], author: ['author', 'icmlauthor', 'neuripsauthor', 'NeurIPSauthor'] };
  for (const n of names) if (/\.tex$|\.sty$|\.cls$/i.test(n)) {
    const t = read(n);
    for (const m of t.matchAll(/\\(?:re)?newcommand\{\\([a-zA-Z]+)\}(?:\[[^\]]*\])?\{([^{}]*\\(title|author)\s*\{#1[^{}]*\})\s*\}/g)) alias[m[3]].push(m[1]);
  }
  const grab = (cmd) => { const m = new RegExp('\\\\' + cmd + '\\s*\\{', 'm').exec(src); if (!m) return null; const [a] = readArg(src, m.index + cmd.length + 1); return a; };
  const titleRaw = alias.title.map(c => grab(c)).find(Boolean), authorRawArg = alias.author.map(c => grab(c)).find(Boolean);
  let title = titleRaw ? cleanText(stripCommands(titleRaw)) : (filename || '').replace(/\.(tex|zip|gz|tgz)$/i, '').replace(/_/g, ' ');
  const authorsRaw = authorRawArg ? cleanText(stripCommands(authorRawArg.replace(/\\thanks\{[^}]*\}/g, '').replace(/\\and/g, '; '))) : '';
  // 前言区（documentclass 之前的导言）丢弃
  src = preTitle;

  // 浮动体（图/表/算法）抽取
  const figures = [];
  let fN = 0, tN = 0, aN = 0;
  src = src.replace(/\\begin\{(figure|figure\*|table|table\*|wraptable|algorithm|algorithm\*|subfigure|sidewaystable)\}([\s\S]*?)\\end\{\1\}/g, (all, env, body) => {
    const cap = /\\caption(?:\[[^\]]*\])?\{((?:[^{}]|\{(?:[^{}]*\})*?)*)\}/.exec(body);
    const isTable = /table/.test(env), isAlgo = /algorithm/.test(env);
    const n = isTable ? ++tN : isAlgo ? ++aN : ++fN;
    const label = /\\label\{([^}]+)\}/.exec(body)?.[1];
    const capText = cap ? cleanText(stripCommands(cap[1])) : '(无图注)';
    if (isAlgo && !cap) return '\n';
    const text = isTable ? '\n' + cleanText(stripCommands(body)) + '\n' : '\n';
    figures.push({ id: (isTable ? 'Table ' : isAlgo ? 'Algorithm ' : 'Figure ') + n, kind: isTable ? 'table' : isAlgo ? 'algorithm' : 'figure', number: String(n), caption: capText, label, page: null });
    return `\n@@F${figures.length - 1}@@${text}`;
  });

  // 章节切分（层级继承：子节未命中关键词时沿用父节类型）
  // \ref{label} → Figure n / Table n（否则交叉引用丢失，图表的"正文引用"无法定位）
  const labelMap = Object.fromEntries(figures.filter(f => f.label).map(f => [f.label, f.id]));
  src = src.replace(/((?:Figures?|Figs?\.|Tables?|Tabs?\.|Algorithms?|Alg\.?|图|表|Equations?|Eqs?\.|Sections?|Secs?\.|Appendix|Appendices)~?)\s*\\(?:ref|autoref|cref|Cref|vref)\*?\{([^}]+)\}/g, (m, pre, l) => labelMap[l.trim()] ? `${pre} ${labelMap[l.trim()].replace(/^\S+\s/, '')}` : pre);
  src = src.replace(/\\(?:ref|autoref|cref|Cref|vref)\*?\{([^}]+)\}/g, (m, l) => labelMap[l.trim()] || '');
  src = src.replace(/\\pageref\{([^}]+)\}/g, '').replace(/\\eqref\{([^}]+)\}/g, '(式)');
  const raw = stripCommands(src).replace(/\n+@@H(\d)@@/g, '\n@@H$1@@');
  const parts = raw.split(/\n@@H(\d)@@/);
  const sections = [{ id: 's0', title: '首页（标题/作者/摘要）', kind: 'front', level: 0, page: null }];
  const blocks = []; let si = 0; let n = 0;
  parts.forEach((chunk, idx) => {
    if (idx > 1 && idx % 2 === 0) {
      const level = +parts[idx - 1];
      const lineEnd = chunk.indexOf('\n');
      const title = cleanText(lineEnd < 0 ? chunk : chunk.slice(0, lineEnd)).slice(0, 120);
      const body = lineEnd < 0 ? '' : chunk.slice(lineEnd);
      let kind = sectionKind(title) || 'other';
      if (kind === 'other' && level > 1) { const parent = [...sections].reverse().find(s => s.level < level && s.level > 0); if (parent && parent.kind !== 'other') kind = parent.kind; }
      n++; sections.push({ id: 's' + n, title, kind, level, page: null }); si = n;
      chunk = body;
    }
    for (const para of chunk.split(/\n\s*\n/)) {
      let text = cleanText(para.replace(/@@F(\d+)@@/g, (_, k) => `\n[图表: ${figures[+k].id}]`));
      if (!text || text.length < 2) continue;
      if (figures.length) {
        text = text.replace(/\\begin\{(itemize|enumerate|description)\}/g, '\n').replace(/\\end\{(itemize|enumerate|description)\}/g, '\n');
      }
      blocks.push({ id: 'b' + blocks.length, page: null, section: sections[si].id, text });
    }
  });
  // 为图表分配章节
  for (const f of figures) {
    const idx = blocks.findIndex(b => b.text.includes(`[图表: ${f.id}]`));
    if (idx >= 0) { f.section = blocks[idx].section; f.block = blocks[idx].id; }
  }
  // 参考文献存在性
  const hasBib = /\\begin\{thebibliography\}/.test(src) || names.some(x => /\.bbl$/.test(x));
  if (hasBib) sections.push({ id: 's' + sections.length, title: 'References', kind: 'references', level: 1, page: null });
  const chars = blocks.reduce((s, b) => s + b.text.length, 0);
  return {
    source: 'tex', sections, blocks, figures, pages: [],
    meta: { title: title.slice(0, 300), authorsRaw, mainFile: main },
    stats: { pages: null, chars, tokens: Math.ceil(chars / 3.2), sections: sections.length, figures: figures.length, empty: chars < 200 },
  };
}
