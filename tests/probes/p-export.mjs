// Probe R1-B-01/03/04/14 and R1-C-02: exportPaper pptx/html, bibtexOne, csvLine
import fs from 'node:fs';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
import { WORK, REPO, mod } from './lib.mjs';

process.env.PAPERFLOW_DATA = path.join(WORK, 'data-exports');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-exports');
const { exportPaper, bibtexOne, csvLine, csvHead } = await import(mod('server/export/index.mjs'));
const { xmlOk } = await import(mod('server/export/ooxml.mjs'));

const md = ['# 板块 1：文献基本资料', '', '- 标题：Sample', '- 作者：Alice', '', '---', '', '# 板块 2：主要研究内容', '', '- 要点 **bold** 与 `code` 与 *italic*', '', '---', '', '# 板块 3：研究方法', '', '- 方法 A', '- 方法 B'].join('\n');
const paper = {
  id: 'p_probe', title: 'Sample Paper on Probing', title_zh: '示例论文', authors: ['Alice Smith', 'Bob Jones'], year: 2024, venue: 'ProbeConf <img src=x onerror=alert(1)>',
  doi: '10.1234/probe', arxiv_id: '2401.00001', tags: ['probe', 'test'], field: 'cs', research_type: '研究论文',
  reading: { markdown: md, one_line: '一句话总结', importance: 4, tags: ['probe'], field: 'cs', research_type: '研究论文', generated_at: '2026-12-21T00:00:00Z', quotes: [], blocks: {} },
};
const out = {};

// ---- R1-B-01: PPTX ----
{
  const r = exportPaper(paper, 'pptx');
  const zip = unzipSync(new Uint8Array(r.buf));
  const names = Object.keys(zip);
  const slideNames = names.filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  const dir = path.join(WORK, 'probes', 'xml-pptx'); fs.mkdirSync(dir, { recursive: true });
  const selfCheck = {};
  for (const n of slideNames) { const s = strFromU8(zip[n]); fs.writeFileSync(path.join(dir, path.basename(n)), s); selfCheck[n] = xmlOk(s); }
  const appXml = strFromU8(zip['docProps/app.xml']);
  fs.writeFileSync(path.join(dir, 'app.xml'), appXml);
  out.pptx = { name: r.name, slides: slideNames.length, slideNames, xmlOk_self: selfCheck, app_xml_slides: /<Slides>([^<]*)<\/Slides>/.exec(appXml)?.[1], app_xml_tail: appXml.slice(-160) };
}

// ---- R1-B-03 / R1-C-02: HTML ----
{
  const evil = JSON.parse(JSON.stringify(paper));
  evil.title = 'Title <img src=x onerror=alert(1)> Probe';
  evil.title_zh = '';
  evil.reading.markdown = '# 板块 <img src=x onerror=alert(2)>\n\n**bold** and `code`\n\n<script>alert(3)</script>\n\n- item <b onmouseover=alert(4)>x</b>';
  const r = exportPaper(evil, 'html');
  const html = r.buf.toString('utf8');
  const scriptTags = [...html.matchAll(/<script\b[^>]*>/g)].map(m => m[0]);
  out.html = {
    name: r.name, bytes: html.length,
    scriptTags,
    external: /<script[^>]+src="https?:/.test(html),
    integrity: /integrity=/.test(html), crossorigin: /crossorigin=/.test(html),
    local_fallback: /marked[^"']*\.js/.test(html) && !/https?:/.test(html.match(/<script[^>]+src="([^"]+)"/)?.[1] || 'https://'),
    innerHTML: html.includes('s.innerHTML=marked.parse(s.textContent)'),
    raw_img_in_markdown_section: html.includes('<section class="slide"># 板块 <img src=x onerror=alert(2)>'),
    raw_venue_in_header: /<small>2024 · ProbeConf <img src=x onerror=alert\(1\)><\/small>/.test(html),
    title_tag: /<title>([^<]*)<\/title>/.exec(html)?.[1],
    header_slice: html.slice(html.indexOf('<body>'), html.indexOf('<body>') + 420),
    script_slice: html.slice(html.indexOf('<script')),
  };
}

// ---- R1-B-04: BibTeX ----
{
  const p2 = { ...paper, title: 'Attention {A} & 100% $x_1$ #tag ~ ^ <b>bold</b> C:\\path\\to', authors: ['Alice Smith'], year: 2024, venue: 'Probe Conf' };
  const bib = bibtexOne(p2);
  out.bibtex = { bib, backslash_brace: /\\[{}]/.test(bib), open_braces: (bib.match(/{/g) || []).length, close_braces: (bib.match(/}/g) || []).length };
}

// ---- R1-B-14: CSV ----
{
  const p3 = { id: 'p_csv', title: 'CR-only\rTitle', title_zh: '', year: 2024, venue: 'V', doi: 'd', arxiv_id: 'a', source: 'manual', lab: null, field: null, status: 'new', tracker_status: null, research_type: null, tags: [], one_line: null, importance: null, published_date: null };
  const line = csvLine(p3);
  out.csv = { header: csvHead().trim(), line_json: JSON.stringify(line), has_quotes: line.includes('"'), splits_rows: line.split('\n').length, lines_on_cr: line.split('\r').length };
}
fs.writeFileSync(path.join(WORK, 'probes', 'exports.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
