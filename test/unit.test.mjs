// 最小单元测试基线（T-01：台账指出「零 node --test 执行」）。
// 只测不依赖数据库/网络的纯函数：TeX 解包、OOXML 生成、编译器。
// 运行：npm test   （或 node --test test/）
// 首条 import 必须是 './env.mjs'：在 db.mjs 等模块求值前把 DATA_DIR/TMP_DIR 指到系统临时目录（台账 BL-34 A-2/T-1/T-2）
import './env.mjs';
import { TEST_TMP_BASE } from './env.mjs';
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { zipSync, strToU8, unzipSync, strFromU8 } from 'fflate';
import { gzipSync } from 'node:zlib';
import { unpackSource } from '../server/ingest/tex.mjs';
import { mdBlocks, inlineRuns, docxFromMarkdown, xmlOk } from '../server/export/ooxml.mjs';
import { tok, cut, BM25 } from '../server/pipeline/compiler.mjs';
import { softenText } from '../server/llm/providers.mjs';
import { scheduleDue } from '../server/tracker/schedule.mjs';
import { db } from '../server/db.mjs';

// 收尾：关闭 SQLite 连接并清理临时目录（不触碰仓库内 paperflow/data）
after(() => {
  try { db.close(); } catch {}
  try { fs.rmSync(TEST_TMP_BASE, { recursive: true, force: true }); } catch {}
});

// 构造一个单文件 ustar 包（untar 只读 name/size/type 字段）
function tarOne(name, body) {
  const b = Buffer.alloc(512 * 2);
  b.write(name, 0); b.write('0000644\0', 100);
  b.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
  b[156] = 0x30; b.write('ustar', 257);
  body.copy(b, 512);
  return b;
}

test('tex: zip 源码包可解包（基线缺 unzipSync 导入，必抛 ReferenceError）', () => {
  const z = zipSync({ 'main.tex': strToU8('\\section{Hi}\nHello\n') });
  const r = unpackSource(z, 'src.zip');
  assert.equal(r.container, 'zip');
  assert.deepEqual(Object.keys(r.files), ['main.tex']);
});

test('tex: 单文件超过 64MB 的 zip 被拦截', () => {
  const z = zipSync({ 'big.tex': new Uint8Array(70 * 1024 * 1024) });
  assert.throws(() => unpackSource(z, 'src.zip'), /超过上限/);
});

test('tex: gunzip 解压超过上限被拦截（传入较小上限，避免构造/解压 400MB 级明文，台账 60a817）', () => {
  const gz = gzipSync(Buffer.alloc(2 * 1024 * 1024));
  assert.throws(() => unpackSource(gz, 'src.tar.gz', 1024 * 1024), /maxOutputLength|buffer/i);
  // 未超限时正常解包（确认上限参数本身不是无条件拒绝）
  const ok = gzipSync(Buffer.from('hello'));
  assert.equal(unpackSource(ok, 'src.tex', 1024 * 1024).files['main.tex'].toString('utf8'), 'hello');
});

test('tex: tar.gz 正常解包', () => {
  const tar = tarOne('main.tex', Buffer.from('\\section{A}\nHello\n', 'utf8'));
  const r = unpackSource(gzipSync(tar), 'src.tar.gz');
  assert.equal(r.container, 'tar.gz');
  assert.ok(r.files['main.tex'].toString('utf8').includes('\\section{A}'));
});

test('ooxml: mdBlocks 识别标题、段落、列表、表格', () => {
  const b = mdBlocks('# 标题\n\n段落\n\n- 项一\n- 项二\n\n| a | b |\n|---|---|\n| 1 | 2 |');
  assert.deepEqual(b.map(x => x.type), ['h', 'p', 'list', 'table']);
  assert.equal(b[0].level, 1);
  assert.equal(b[2].items.length, 2);
  assert.deepEqual(b[3].rows, [['a', 'b'], ['1', '2']]);
});

test('ooxml: inlineRuns 分隔符宽度正确且不重复正文（F-02）', () => {
  const runs = inlineRuns('前 **粗** 中 *斜* 后');
  assert.equal(runs.map(r => r.text).join(''), '前 粗 中 斜 后');
  assert.ok(runs.find(r => r.text === '粗').bold);
  assert.ok(runs.find(r => r.text === '斜').italic);
});

test('ooxml: docxFromMarkdown 产出合法 zip 与 XML', () => {
  const buf = docxFromMarkdown('# 标题\n\n正文 **加粗** 结束', '测试');
  const files = unzipSync(new Uint8Array(buf));
  for (const n of ['[Content_Types].xml', 'word/document.xml', 'word/styles.xml']) assert.ok(files[n], n);
  const doc = strFromU8(files['word/document.xml']);
  assert.ok(doc.includes('加粗'));
  assert.ok(doc.includes('<w:b/>'), '加粗标记应产出 <w:b/>（台账 02bc85）');
  assert.ok(xmlOk(doc));
  // xmlOk 自身：自闭合标签与配对错误
  assert.equal(xmlOk('<a x="1"><b/><c y="a>b"/></a>'), true);
  assert.equal(xmlOk('<a><b></a>'), false);
});

test('ooxml: pptxFromMarkdown slide XML 全部良构且 app.xml Slides 为数字（F-05）', async () => {
  const { pptxFromMarkdown } = await import('../server/export/ooxml.mjs');
  const md = ['# 板块 1', '', '正文 **粗体** 与 `code`', '', '---', '', '# 板块 2', '', '- 要点 A', '- 要点 B', '', '---', '', '# 板块 3', '', '结尾'].join('\n');
  const buf = pptxFromMarkdown(md, '测试标题');
  const files = unzipSync(new Uint8Array(buf));
  const slides = Object.keys(files).filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
  assert.equal(slides.length, 3);
  for (const n of slides) assert.equal(xmlOk(strFromU8(files[n])), true, n + ' 非良构');
  const app = strFromU8(files['docProps/app.xml']);
  assert.ok(app.includes('<Slides>3</Slides>'));
  assert.ok(!app.includes('${'));
  assert.ok(app.startsWith('<?xml'));
});

test('ooxml: DOCX/PPTX 保留 **粗体**、`代码`、*斜体* 与 __粗体__ 样式（BL-23）', async () => {
  const { pptxFromMarkdown } = await import('../server/export/ooxml.mjs');
  assert.ok(inlineRuns('前 **粗** 后').find(r => r.text === '粗').bold);
  assert.ok(inlineRuns('前 __粗__ 后').find(r => r.text === '粗').bold);
  assert.ok(inlineRuns('前 `码` 后').find(r => r.text === '码').code);
  assert.ok(inlineRuns('前 *斜* 后').find(r => r.text === '斜').italic);
  const doc = strFromU8(unzipSync(new Uint8Array(docxFromMarkdown('正文 **加粗** 与 `代码` 与 *斜体*', 'T')))['word/document.xml']);
  assert.ok(doc.includes('<w:b/></w:rPr><w:t xml:space="preserve">加粗</w:t>'));
  assert.ok(doc.includes('Consolas"/></w:rPr><w:t xml:space="preserve">代码</w:t>'));
  assert.ok(doc.includes('<w:i/></w:rPr><w:t xml:space="preserve">斜体</w:t>'));
  const ppt = strFromU8(unzipSync(new Uint8Array(pptxFromMarkdown('# 标题\n\n正文 **加粗** 与 *斜体*', 'T')))['ppt/slides/slide1.xml']);
  assert.ok(ppt.includes('b="1"') && ppt.includes('<a:t>加粗</a:t>'));
  assert.ok(ppt.includes('i="1"') && ppt.includes('<a:t>斜体</a:t>'));
});

test('export: HTML 导出无脚本/无外部依赖，标题 venue 与正文 HTML 全部转义（F-06）', async () => {
  const fs = await import('node:fs'); const os = await import('node:os'); const path = await import('node:path');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-test-'));
  process.env.PAPERFLOW_DATA = path.join(tmp, 'data'); process.env.PAPERFLOW_TMP = path.join(tmp, 'tmp');
  const { exportPaper, bibtexOne, csvLine } = await import('../server/export/index.mjs');
  const paper = {
    id: 'p_t', title: 'Title <img src=x onerror=alert(1)> Probe', title_zh: '', authors: ['Alice Smith'], year: 2024,
    venue: 'ProbeConf <img src=x onerror=alert(1)>', doi: '10.1/x', arxiv_id: '', tags: ['t'], field: 'cs', research_type: '研究论文',
    reading: { markdown: '# 板块 <img src=x onerror=alert(2)>\n\n**bold** and `code`\n\n<script>alert(3)</script>\n\n- item <b onmouseover=alert(4)>x</b> [bad](javascript:alert(1))', one_line: '一句话', generated_at: '2026-12-21T00:00:00Z', quotes: [] },
  };
  const html = exportPaper(paper, 'html').buf.toString('utf8');
  assert.ok(!/<script\b/i.test(html), 'HTML 不应包含任何 script 标签');
  assert.ok(!/https?:\/\/cdn/i.test(html));
  assert.ok(!html.includes('innerHTML=marked.parse'));
  assert.ok(!html.includes('ProbeConf <img'));
  assert.ok(!html.includes('<img src=x'));
  assert.ok(html.includes('ProbeConf &lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('&lt;script&gt;alert(3)&lt;/script&gt;'));
  assert.ok(html.includes('<strong>bold</strong>') && html.includes('<code>code</code>'));
  assert.ok(!html.includes('javascript:alert'));
  // BibTeX：不二次转义花括号、& 保持转义、~ ^ \ 处理、花括号配平
  const bib = bibtexOne({ ...paper, title: 'Attention {A} & 100% $x_1$ #tag ~ ^ <b>bold</b> C:\\path\\to', authors: ['Alice Smith'], venue: 'Probe Conf', arxiv_id: '', tags: [] });
  assert.ok(!/\\[{}]/.test(bib), '不得出现反斜杠+花括号');
  assert.ok(bib.includes('Attention {A} \\& 100\\% \\$x\\_1\\$ \\#tag'));
  assert.ok(bib.includes('\\textasciitilde{}') && bib.includes('\\textasciicircum{}') && bib.includes('C:\\textbackslash{}path\\textbackslash{}to'));
  assert.equal((bib.match(/{/g) || []).length, (bib.match(/}/g) || []).length);
  // CSV：\r 加引号
  const line = csvLine({ id: 'p_csv', title: 'CR-only\rTitle', title_zh: '', year: 2024, venue: 'V', doi: 'd', arxiv_id: 'a', source: 'manual', lab: null, field: null, status: 'new', tracker_status: null, research_type: null, tags: [], one_line: null, importance: null, published_date: null });
  assert.equal(line, 'p_csv,"CR-only\rTitle",,2024,V,d,a,manual,,,new,,,,,,\n');
  fs.rmSync(tmp, { recursive: true, force: true });
});

test('compiler: tok 对 CJK 加权、cut 截断后加省略号', () => {
  assert.ok(tok('中文字符测试') > tok('abcdef'));
  const c = cut('a b c d e f g h i j k l m n o p', 1);
  assert.ok(c.endsWith(' …'));
  assert.ok(c.length < 'a b c d e f g h i j k l m n o p'.length);
});

test('compiler: BM25 命中相关文档并返回分数', () => {
  const bm = new BM25([{ id: 1, text: 'transformer attention mechanism' }, { id: 2, text: 'diffusion model image generation' }]);
  const r = bm.search('attention transformer');
  assert.equal(r[0].id, 1);
  assert.ok(r[0].score > 0);
});

test('providers: softenText 软化触发内容审核的数学术语，其余文本不变', () => {
  assert.equal(softenText('内射维数与内射模'), '单射维数与单射模');
  assert.equal(softenText('injective dimension'), 'injective dimension');
  assert.equal(softenText('內射'), '單射');
  assert.equal(softenText(null), '');
});

test('tracker: scheduleDue 保留 00 点并回退非法时间（BL-46）', () => {
  const at = (h, m) => new Date(2026, 11, 22, h, m, 0, 0);
  const due = scheduleDue('00:30', at(8, 0));
  assert.equal(due.getHours(), 0);
  assert.equal(due.getMinutes(), 30);
  assert.ok(at(8, 0) >= due);
  assert.ok(at(0, 29) < due);
  assert.equal(scheduleDue('09:05', at(8, 0)).getHours(), 9);
  assert.equal(scheduleDue('09:05', at(8, 0)).getMinutes(), 5);
  assert.equal(scheduleDue('bad', at(8, 0)).getHours(), 9);
  assert.equal(scheduleDue('bad', at(8, 0)).getMinutes(), 0);
  assert.equal(scheduleDue('', at(8, 0)).getHours(), 9);
  assert.equal(scheduleDue('25:70', at(8, 0)).getHours(), 9);
  assert.equal(scheduleDue('25:70', at(8, 0)).getMinutes(), 0);
});
