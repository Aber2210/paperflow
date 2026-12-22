// TeX 解析自检：摘要是否干净、数学符号是否保留、章节数
import fs from 'node:fs';
import { unpackSource, texToDocument } from '../server/ingest/tex.mjs';
const file = process.argv[2]; if (!file) { console.log('用法：node scripts/tex-check.mjs <e-print 源码包>'); process.exit(1); }
const t = texToDocument(unpackSource(fs.readFileSync(file), 'src').files, 'src');
console.log('标题:', t.meta.title, '| 章节', t.sections.length, '| 图表', t.figures.length, '| chars', t.stats.chars);
console.log('章节:', t.sections.map(s => `${s.id}:${s.title}[${s.kind}]`).join(' | '));
const abs = t.sections.find(s => s.kind === 'abstract');
console.log('\n摘要:', abs ? t.blocks.filter(b => b.section === abs.id).map(b => b.text).join(' ').slice(0, 500) : '(无 abstract 节)');
const pick = (re) => { const b = t.blocks.find(b => re.test(b.text)); return b ? b.text.slice(0, 400) : '(未找到)'; };
console.log('\n含 sqrt 段落:', pick(/√/));
console.log('\n含下标段落:', pick(/d_k|d_model|d_\{k/));
console.log('\n首段正文:', t.blocks.slice(1, 3).map(b => b.text.slice(0, 220)).join('\n---\n'));
