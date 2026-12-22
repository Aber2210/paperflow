// 导出自检：下载单篇各格式 + 批量格式 + 备份 zip，校验 OOXML 良构与内容
//   node scripts/export-check.mjs [paperId]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';
const BASE = process.env.PAPERFLOW_URL || 'http://127.0.0.1:3000';
const OUT = path.join(process.env.PAPERFLOW_TMP || path.join(os.tmpdir(), 'paperflow'), 'exports'); fs.mkdirSync(OUT, { recursive: true });
const paperId = process.argv[2] || (await (await fetch(BASE + '/api/papers?status=read&size=1')).json()).items[0]?.id;
if (!paperId) { console.log('没有已精读论文'); process.exit(1); }
const get = async (p) => { const r = await fetch(BASE + p); if (!r.ok) throw new Error(`${p} → ${r.status} ${await r.text()}`); return { buf: Buffer.from(await r.arrayBuffer()), name: decodeURIComponent((r.headers.get('content-disposition') || '').split("''")[1] || ''), type: r.headers.get('content-type') }; };
const xmlOk = (s) => { if (/<!DOCTYPE|<!ENTITY/.test(s)) return false; let d = 0; for (const m of s.matchAll(/<\/?[A-Za-z][^>]*?>/g)) { if (m[0].startsWith('</')) d--; else if (!m[0].endsWith('/>')) d++; if (d < 0) return false; } return d === 0; };
let bad = 0; const report = (ok, msg) => { console.log((ok ? '  ✓ ' : '  ✕ ') + msg); if (!ok) bad++; };
for (const fmt of ['md', 'json', 'html', 'docx', 'pptx']) {
  try { const f = await get(`/api/papers/${paperId}/export?format=${fmt}`); const file = path.join(OUT, f.name || `paper.${fmt}`); fs.writeFileSync(file, f.buf); console.log(`${fmt.padEnd(5)} ${String(f.buf.length).padStart(8)} B  ${f.type}  ${f.name}`);
    if (fmt === 'docx' || fmt === 'pptx') { const z = unzipSync(new Uint8Array(f.buf)); const names = Object.keys(z); const need = fmt === 'docx' ? ['[Content_Types].xml', 'word/document.xml', '_rels/.rels'] : ['[Content_Types].xml', 'ppt/presentation.xml', '_rels/.rels']; report(need.every(n => names.includes(n)), `OOXML 必需部件 ${need.length}/${need.length}（共 ${names.length} 个）`);
      let xmlok = true; for (const [n, d] of Object.entries(z)) if (/\.xml$|\.rels$/.test(n) && !xmlOk(strFromU8(d))) { xmlok = false; console.log('    XML 良构失败:', n); } report(xmlok, '全部 XML 良构');
      const main = strFromU8(z[fmt === 'docx' ? 'word/document.xml' : 'ppt/presentation.xml']); if (fmt === 'docx') report(/<w:body>[\s\S]*<w:sectPr/.test(main), 'document.xml 含 body/sectPr'); else report(/<p:sldIdLst>[\s\S]*<p:sldId /.test(main), `presentation.xml 含幻灯片列表（${(main.match(/<p:sldId /g) || []).length} 页）`);
      if (fmt === 'pptx') { const slides = names.filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n)); report(slides.length > 0, `幻灯片页数 ${slides.length}`); const texts = strFromU8(z[slides[0]]).match(/<a:t>([^<]*)<\/a:t>/g)?.map(s => s.replace(/<[^>]+>/g, '')) || []; console.log('    首页文本样例:', texts.slice(0, 3).join(' | ').slice(0, 160)); }
      if (fmt === 'docx') { const paras = (main.match(/<w:p[ >]/g) || []).length; console.log(`    段落数 ${paras}，标题样式 ${(main.match(/w:val="Heading/g) || []).length} 个`); }
    }
    if (fmt === 'md') report(f.buf.includes('板块 1') || /#/.test(f.buf.toString()), `Markdown ${f.buf.length} 字符，含 ${(f.buf.toString().match(/^# /gm) || []).length} 个一级标题`);
    if (fmt === 'json') { const j = JSON.parse(f.buf.toString()); const rk = j.reading ? Object.keys(j.reading) : []; report(!!j.reading?.blocks && Object.keys(j.reading.blocks).length === 11 && !!j.reading.quick, `JSON reading 含 11 板块 / reading 字段 ${rk.length} 个（总 ${Object.keys(j).length}）`); }
    if (fmt === 'html') report(/<html[\s\S]*<\/html>/i.test(f.buf.toString()) && /<style>/.test(f.buf.toString()), 'HTML 完整且内联样式');
  } catch (e) { bad++; console.log(`${fmt} ✕ ${e.message}`); }
}
for (const [p, label] of [['/api/papers/export?format=bibtex', 'BibTeX'], ['/api/papers/export?format=csv', 'CSV'], ['/api/papers/export?format=json', '批量 JSON'], ['/api/backup', '备份 zip']]) {
  try { const f = await get(p); const name = label === '备份 zip' ? 'backup.zip' : 'bulk.' + label.split(' ').pop().toLowerCase(); fs.writeFileSync(path.join(OUT, name), f.buf); let note = ''; if (label === '备份 zip') { const z = unzipSync(new Uint8Array(f.buf)); const tops = [...new Set(Object.keys(z).map(n => n.split('/')[0]))]; note = `顶层 ${tops.slice(0, 6).join(', ')}（${Object.keys(z).length} 个文件）`; } else note = f.buf.toString('utf8').split('\n')[0].slice(0, 80); console.log(`${label.padEnd(8)} ${String(f.buf.length).padStart(8)} B  ${note}`); } catch (e) { bad++; console.log(`${label} ✕ ${e.message}`); }
}
console.log(bad ? `\n${bad} 项失败` : '\n全部通过'); process.exit(bad ? 1 : 0);
