// OOXML 极简生成器：Markdown → DOCX / PPTX（零第三方文档库，仅用 fflate 打包）
import { zipSync, strToU8 } from 'fflate';

const x = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const zip = (files) => Buffer.from(zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])), { level: 6 }));

// ---------- Markdown 块解析（标题/段落/列表/表格/引用/分隔线）----------
export function mdBlocks(md) {
  const lines = String(md || '').replace(/\r/g, '').split('\n'); const out = []; let i = 0;
  while (i < lines.length) {
    const l = lines[i]; const t = l.trim();
    if (!t) { i++; continue; }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(t)) { out.push({ type: 'hr' }); i++; continue; }
    let m;
    if ((m = /^(#{1,6})\s+(.*)$/.exec(t))) { out.push({ type: 'h', level: m[1].length, text: m[2].trim() }); i++; continue; }
    if (/^\|.*\|\s*$/.test(t) && i + 1 < lines.length && /^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i + 1])) {
      const rows = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) { if (!/^\s*\|?[\s:|-]+\|?\s*$/.test(lines[i])) rows.push(lines[i].trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim())); i++; }
      out.push({ type: 'table', rows }); continue;
    }
    if ((m = /^\s*([•·▪◦–—>-]|\*|(\d{1,3})[.)]|([a-z])[.)])\s+(.*)$/.exec(l)) && !/^>\s*/.test(l)) {
      const items = [];
      while (i < lines.length && (m = /^(\s*)(?:([•·▪◦–—>-]|\*|(\d{1,3})[.)]|([a-z])[.)]))\s+(.*)$/.exec(lines[i]))) { items.push({ indent: Math.floor(m[1].replace(/\t/g, '  ').length / 2), ordered: !!m[3] || !!m[4], marker: m[3] ? m[3] + '.' : m[4] ? m[4] + '.' : '', text: m[5] }); i++; }
      out.push({ type: 'list', items }); continue;
    }
    if (/^>/.test(l)) { let buf = []; while (i < lines.length && /^>/.test(lines[i])) { buf.push(lines[i].replace(/^>\s?/, '')); i++; } out.push({ type: 'quote', text: buf.join(' ') }); continue; }
    const buf = [t]; i++;
    while (i < lines.length && lines[i].trim() && !/^\s*(#{1,6}\s|[-*•\d>]|\|)/.test(lines[i]) && !/^(-{3,})$/.test(lines[i].trim())) { buf.push(lines[i].trim()); i++; }
    out.push({ type: 'p', text: buf.join(' ') });
  }
  return out;
}
// 标记定界宽度：**bold** / __bold__ 是 2 字符，*italic* / _italic_ / `code` 是 1 字符。
// 原实现一律 slice(2,-2) 并用 s.slice(1,-1) 兜底，导致 *italic* → "tali"、`abc` → "b"（台账 F-02）；
// 更严重的是 last 用 s[0].length 推进（恒为 1），使匹配之后的正文被整段重复输出。
// 2026-12-21：补齐 __bold__ 分支（此前只匹配 **_，__x__ 会被拆成 _x_ 丢字），斜体判定改为「单字符定界符」。
export const inlineRuns = (text) => {
  const runs = []; const re = /(\*\*[^*]+\*\*|__[^_]+__|`[^`]+`|\*[^*]+\*|_[^_]+_)/g; let last = 0, m;
  while ((m = re.exec(text))) {
    if (m.index > last) runs.push({ text: text.slice(last, m.index) });
    const s = m[0]; const bold = /^(\*\*|__)/.test(s); const code = /^`/.test(s); const n = bold || code ? (code ? 1 : 2) : 1;
    const italic = !bold && !code && (s.startsWith('*') || s.startsWith('_'));
    runs.push({ text: s.slice(n, -n), bold, code, italic });
    last = m.index + s.length;
  }
  if (last < text.length) runs.push({ text: text.slice(last) });
  return runs.filter(r => r.text);
};
const plain = (s) => String(s || '').replace(/\*\*|`|__/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');
// 只去掉 Markdown 链接语法，保留 **/__/* 定界符交给 inlineRuns 解析样式（此前先 plain() 把定界符全删了，粗体/代码样式失效）。
const stripLinks = (s) => String(s || '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

// ---------- DOCX ----------
const W = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const wRuns = (text, extra = '') => inlineRuns(stripLinks(text)).map(r => `<w:r><w:rPr>${r.bold ? '<w:b/>' : ''}${r.italic ? '<w:i/>' : ''}${r.code ? '<w:rFonts w:ascii="Consolas" w:hAnsi="Consolas"/>' : ''}${extra}</w:rPr><w:t xml:space="preserve">${x(r.text)}</w:t></w:r>`).join('');
const para = (inner, style, ppr = '') => `<w:p><w:pPr>${style ? `<w:pStyle w:val="${style}"/>` : ''}${ppr}</w:pPr>${inner}</w:p>`;

export function docxFromMarkdown(md, title = 'PaperFlow') {
  const body = [];
  body.push(para(`<w:r><w:t xml:space="preserve">${x(title)}</w:t></w:r>`, 'Title'));
  for (const b of mdBlocks(md)) {
    if (b.type === 'hr') body.push(para('<w:r><w:br w:type="page"/></w:r>'));
    else if (b.type === 'h') body.push(para(wRuns(b.text), b.level === 1 ? 'Heading1' : b.level === 2 ? 'Heading2' : 'Heading3'));
    else if (b.type === 'p') body.push(para(wRuns(b.text)));
    else if (b.type === 'quote') body.push(para(wRuns(b.text, '<w:i/><w:color w:val="555555"/>'), 'Quote'));
    else if (b.type === 'list') for (const it of b.items) body.push(para(wRuns(it.text), '', `<w:ind w:left="${360 + it.indent * 360}"/><w:spacing w:after="60"/>`).replace('<w:r>', it.ordered ? `<w:r><w:t xml:space="preserve">${x(it.marker)} </w:t></w:r><w:r>` : '<w:r><w:t xml:space="preserve">• </w:t></w:r><w:r>'));
    else if (b.type === 'table') {
      const cols = Math.max(...b.rows.map(r => r.length), 1); const w = Math.floor(9360 / cols);
      body.push(`<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${`<w:gridCol w:w="${w}"/>`.repeat(cols)}</w:tblGrid>` +
        b.rows.map((r, ri) => `<w:tr>${Array.from({ length: cols }, (_, c) => `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/></w:tcPr>${para(ri === 0 ? `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${x(plain(r[c] || ''))}</w:t></w:r>` : wRuns(r[c] || ''))}</w:tc>`).join('')}</w:tr>`).join('') + '</w:tbl>');
      body.push(para(''));
    }
  }
  body.push('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1300" w:bottom="1440" w:left="1300" w:header="720" w:footer="720" w:gutter="0"/></w:sectPr>');
  const border = ['top', 'left', 'bottom', 'right', 'insideH', 'insideV'].map(s => `<w:${s} w:val="single" w:sz="4" w:space="0" w:color="BFBFBF"/>`).join('');
  return zip({
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`,
    '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="${W}"><w:body>${body.join('')}</w:body></w:document>`,
    'word/styles.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles xmlns:w="${W}"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Microsoft YaHei"/><w:sz w:val="22"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="120" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:pPr><w:spacing w:after="360"/></w:pPr><w:rPr><w:b/><w:sz w:val="44"/><w:color w:val="1F3864"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/><w:spacing w:before="240" w:after="200"/></w:pPr><w:rPr><w:b/><w:sz w:val="36"/><w:color w:val="1F3864"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/><w:spacing w:before="280" w:after="140"/></w:pPr><w:rPr><w:b/><w:sz w:val="28"/><w:color w:val="2E5496"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="2"/><w:spacing w:before="200" w:after="100"/></w:pPr><w:rPr><w:b/><w:sz w:val="24"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:pPr><w:ind w:left="480"/><w:spacing w:before="80" w:after="80"/></w:pPr><w:rPr><w:i/><w:color w:val="555555"/></w:rPr></w:style>
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:tblPr><w:tblBorders>${border}</w:tblBorders></w:tblPr></w:style></w:styles>`,
    'docProps/core.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${x(title)}</dc:title><dc:creator>PaperFlow</dc:creator><cp:lastModifiedBy>PaperFlow</cp:lastModifiedBy><dcterms:created xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:created><dcterms:modified xsi:type="dcterms:W3CDTF">${new Date().toISOString()}</dcterms:modified></cp:coreProperties>`,
    'docProps/app.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><Application>PaperFlow</Application><AppVersion>1.0</AppVersion></Properties>`,
  });
}

// ---------- PPTX ----------
const A = 'http://schemas.openxmlformats.org/drawingml/2006/main', R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships', P = 'http://schemas.openxmlformats.org/presentationml/2006/main';
const HEAD = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>`;
const grp = '<p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>';
const CLR = 'bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"';

export function pptxFromMarkdown(md, title = 'PaperFlow') {
  const slides = String(md || '').replace(/^\s*---\s*\n/, '').split(/\n(?:---|\*\*\*|___)\s*\n/).map(s => s.trim()).filter(Boolean);
  const files = []; const rels = [];
  const tx = (id, name, off, ext, paras) => `<p:sp><p:nvSpPr><p:cNvPr id="${id}" name="${name}"/><p:cNvSpPr txBox="1"/><p:nvPr/></p:nvSpPr><p:spPr><a:xfrm><a:off x="${off[0]}" y="${off[1]}"/><a:ext cx="${ext[0]}" cy="${ext[1]}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom><a:noFill/></p:spPr><p:txBody><a:bodyPr wrap="square" lIns="0" tIns="0" rIns="0" bIns="0"/><a:lstStyle/><a:p><a:endParaRPr lang="zh-CN"/></a:p>${paras}</p:txBody></p:sp>`;
  const run = (text, sz, bold, color) => { const parts = inlineRuns(stripLinks(text)); return parts.map(r => `<a:r><a:rPr lang="zh-CN" sz="${sz}" b="${r.bold || bold ? 1 : 0}"${r.italic ? ' i="1"' : ''}><a:solidFill><a:srgbClr val="${color}"/></a:solidFill><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/></a:rPr><a:t>${x(r.text)}</a:t></a:r>`).join(''); };
  slides.forEach((s, idx) => {
    const blocks = mdBlocks(s); const titleB = blocks[0]?.type === 'h' ? blocks.shift().text : `第 ${idx + 1} 页`;
    const body = []; const textAll = blocks.map(b => b.type === 'list' ? b.items.map(i => i.text).join(' ') : b.type === 'table' ? b.rows.map(r => r.join(' ')).join(' ') : b.text).join(' ');
    const sz = textAll.length > 1400 ? 1000 : textAll.length > 900 ? 1100 : textAll.length > 600 ? 1300 : textAll.length > 350 ? 1500 : 1800;
    for (const b of blocks) {
      if (b.type === 'h') body.push(`<a:p><a:pPr><a:spcBef><a:spcPts val="800"/></a:spcBef><a:buNone/></a:pPr>${run(b.text, Math.min(2600, sz + 500), 1, '2E5496')}</a:p>`);
      else if (b.type === 'list') for (const it of b.items) body.push(`<a:p><a:pPr><a:pPrLvl marL="${285750 + it.indent * 285750}" algn="l"><a:buFont typeface="Arial"/><a:buChar char="${it.ordered ? '•' : it.indent ? '–' : '•'}"/></a:pPrLvl></a:pPr>${run((it.ordered ? it.marker + ' ' : '') + it.text, sz, 0, '1F1F1F')}</a:p>`);
      else if (b.type === 'table') for (const [ri, r] of b.rows.entries()) body.push(`<a:p><a:pPr><a:buNone/></a:pPr>${run(r.filter(Boolean).join('  |  '), Math.max(900, sz - 300), ri === 0 ? 1 : 0, ri === 0 ? '1F3864' : '333333')}</a:p>`);
      else if (b.type === 'quote') body.push(`<a:p><a:pPr><a:buNone/></a:pPr>${run(b.text, sz, 0, '555555')}</a:p>`);
      else if (b.type === 'hr') body.push('<a:p><a:pPr><a:buNone/></a:pPr><a:r><a:rPr lang="zh-CN" sz="800"/><a:t>— — —</a:t></a:r></a:p>');
      else body.push(`<a:p><a:pPr><a:buNone/></a:pPr>${run(b.text, sz, 0, '1F1F1F')}</a:p>`);
    }
    const n = idx + 1;
    files.push([`ppt/slides/slide${n}.xml`, `${HEAD}<p:sld xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:cSld><p:spTree>${grp}${tx(2, 'Title', [600000, 340000], [10992000, 1000000], `<a:p><a:pPr><a:buNone/></a:pPr>${run(titleB, 3000, 1, '1F3864')}</a:p>`)}<p:cxnSp><p:nvCxnSpPr><p:cNvPr id="10" name="Line"/><p:cNvCxnSpPr/><p:nvPr/></p:nvCxnSpPr><p:spPr><a:xfrm><a:off x="600000" y="1400000"/><a:ext cx="10992000" cy="0"/></a:xfrm><a:prstGeom prst="line"><a:avLst/></a:prstGeom><a:ln w="12700"><a:solidFill><a:srgbClr val="2E5496"/></a:solidFill></a:ln></p:spPr></p:cxnSp>${tx(3, 'Body', [600000, 1560000], [10992000, 4920000], body.join('') || '<a:p><a:endParaRPr lang="zh-CN"/></a:p>')}${tx(4, 'Footer', [600000, 6580000], [10992000, 220000], `<a:p><a:pPr><a:buNone/></a:pPr>${run(`${x(title).replace(/&amp;/g, '&')} · ${n} / ${slides.length}`, 900, 0, '888888')}</a:p>`)}</p:spTree></p:cSld><p:clrMapOvr><a:overrideClrMapping ${CLR}/></p:clrMapOvr></p:sld>`]);
    files.push([`ppt/slides/_rels/slide${n}.xml.rels`, `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/></Relationships>`]);
    rels.push(`<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${n}.xml"/>`);
  });
  const overrides = files.filter(([k]) => k.endsWith('.xml')).map(([k]) => k).concat(['ppt/presentation.xml', 'ppt/slideMasters/slideMaster1.xml', 'ppt/slideLayouts/slideLayout1.xml', 'ppt/theme/theme1.xml']);
  const ct = (part, type) => `<Override PartName="/${part}" ContentType="${type}"/>`;
  const SLIDE = 'application/vnd.openxmlformats-officedocument.presentationml.';
  return zip({
    '[Content_Types].xml': `${HEAD}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${files.filter(([k]) => /^ppt\/slides\/slide\d+\.xml$/.test(k)).map(([k]) => ct(k, SLIDE + 'slide+xml')).join('')}${ct('ppt/slideMasters/slideMaster1.xml', SLIDE + 'slideMaster+xml')}${ct('ppt/slideLayouts/slideLayout1.xml', SLIDE + 'slideLayout+xml')}${ct('ppt/theme/theme1.xml', 'application/vnd.openxmlformats-officedocument.theme+xml')}${ct('ppt/presentation.xml', SLIDE + 'presentation.main+xml')}${ct('docProps/core.xml', 'application/vnd.openxmlformats-package.core-properties+xml')}${ct('docProps/app.xml', 'application/vnd.openxmlformats-officedocument.extended-properties+xml')}</Types>`,
    '_rels/.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`,
    'ppt/presentation.xml': `${HEAD}<p:presentation xmlns:a="${A}" xmlns:r="${R}" xmlns:p="${P}"><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:sldIdLst>${slides.map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`).join('')}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>`,
    'ppt/_rels/presentation.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>${rels.join('')}</Relationships>`,
    'ppt/slideMasters/slideMaster1.xml': `${HEAD}<p:sldMaster xmlns:a="${A}" xmlns:r="${R}"><p:cSld><p:bg><p:bgPr><a:solidFill><a:srgbClr val="FFFFFF"/></a:solidFill><a:effectLst/></p:bgPr></p:bg><p:spTree>${grp}</p:spTree></p:cSld><p:clrMap ${CLR}/><p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst><p:txStyles><p:titleStyle/><p:bodyStyle/><p:otherStyle/></p:txStyles></p:sldMaster>`,
    'ppt/slideMasters/_rels/slideMaster1.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme" Target="../theme/theme1.xml"/></Relationships>`,
    'ppt/slideLayouts/slideLayout1.xml': `${HEAD}<p:sldLayout xmlns:a="${A}" xmlns:r="${R}" type="blank"><p:cSld name="Blank"><p:spTree>${grp}</p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sldLayout>`,
    'ppt/slideLayouts/_rels/slideLayout1.xml.rels': `${HEAD}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/></Relationships>`,
    'ppt/theme/theme1.xml': `${HEAD}<a:theme xmlns:a="${A}" name="PaperFlow"><a:themeElements><a:clrScheme name="PaperFlow"><a:dk1><a:sysClr val="windowText" lastClr="000000"/></a:dk1><a:lt1><a:sysClr val="window" lastClr="FFFFFF"/></a:lt1><a:dk2><a:srgbClr val="1F3864"/></a:dk2><a:lt2><a:srgbClr val="EEF2F8"/></a:lt2><a:accent1><a:srgbClr val="2E5496"/></a:accent1><a:accent2><a:srgbClr val="4472C4"/></a:accent2><a:accent3><a:srgbClr val="ED7D31"/></a:accent3><a:accent4><a:srgbClr val="A5A5A5"/></a:accent4><a:accent5><a:srgbClr val="FFC000"/></a:accent5><a:accent6><a:srgbClr val="70AD47"/></a:accent6><a:hlink><a:srgbClr val="0563C1"/></a:hlink><a:folHlink><a:srgbClr val="954F72"/></a:folHlink></a:clrScheme><a:fontScheme name="PaperFlow"><a:majorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:majorFont><a:minorFont><a:latin typeface="Calibri"/><a:ea typeface="Microsoft YaHei"/><a:cs typeface=""/></a:minorFont></a:fontScheme><a:fmtScheme name="PaperFlow"><a:fillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:fillStyleLst><a:lnStyleLst><a:ln w="9525"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="19050"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln><a:ln w="25400"><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:ln></a:lnStyleLst><a:effectStyleLst><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle><a:effectStyle><a:effectLst/></a:effectStyle></a:effectStyleLst><a:bgFillStyleLst><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill><a:solidFill><a:schemeClr val="phClr"/></a:solidFill></a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>`,
    'docProps/core.xml': `${HEAD}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${x(title)}</dc:title><dc:creator>PaperFlow</dc:creator></cp:coreProperties>`,
    // 之前 app.xml 误用单引号字符串，`<Slides>${slides.length}</Slides>` 被写成字面量（台账 F-05）；改模板串并补 XML 声明。
    'docProps/app.xml': `${HEAD}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>PaperFlow</Application><PresentationFormat>Widescreen</PresentationFormat><Slides>${slides.length}</Slides></Properties>`,
    ...Object.fromEntries(files),
  });
}

// XML 良构性自检（标签配平 + 实体转义）
// 修正（2026-12-15，由新增的 node --test 用例发现）：原实现用 `/\/\s*>$/.test(m[3])` 判定自闭合，
// 但 m[3] 是「属性串」（不含结尾的 `>`），永远匹配不到 `/>`，于是每个 `<w:pStyle .../>` 都被当成开标签入栈，
// 任何带自闭合标签的 XML（DOCX 全部 5 个部件）都返回 false。改为对整段标签判断 `/.../>`，并让属性可含引号内 `>`。
export function xmlOk(s) {
  const body = String(s).replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  const stack = []; const re = /<(\/?)([A-Za-z_][A-Za-z0-9_:.-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/g; let m;
  while ((m = re.exec(body))) {
    const close = m[1] === '/', name = m[2], attrs = m[3];
    if (close) { if (stack.pop() !== name) return false; }
    else if (!attrs.trimEnd().endsWith('/')) stack.push(name);
  }
  return stack.length === 0 && !/&(?!amp;|lt;|gt;|quot;|apos;|#\d+;|#x[0-9a-fA-F]+;)/.test(body);
}
