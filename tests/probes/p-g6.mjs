// G6 复验（整改新增探针）：BL-25..BL-29 的纯函数/导入/备份/API 行为核对
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { WORK, REPO, mod } from './lib.mjs';


const out = {};
for (const d of ['data-g6', 'tmp-g6']) fs.rmSync(path.join(WORK, d), { recursive: true, force: true });
process.env.PAPERFLOW_DATA = path.join(WORK, 'data-g6');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-g6');

// ---------- BL-25 TeX：href / footnote / 宏 $& / 死代码 / 作者切分 ----------
{
  const tex = await import(mod('server/ingest/tex.mjs'));
  const imp = await import(mod('server/ingest/import.mjs'));
  const src = `\\documentclass{article}
\\newcommand{\\mymac}{A\\&B $& $1}
\\title{Probe Title}
\\author{Alice Smith \\and Bob Jones \\and Alexander the Great}
\\begin{document}
\\section{Intro}
See \\href{https://example.com/secret}{Example text} and note\\footnote{footnote body} and \\mymac{} end.
\\end{document}`;
  const doc = tex.texToDocument({ 'main.tex': Buffer.from(src, 'utf8') }, 'main.tex');
  const body = doc.blocks.map(b => b.text).join('\n');
  out.tex = {
    href_text: body.includes('Example text'),
    href_url_not_leaked: !body.includes('example.com'),
    footnote_marker: body.includes('(脚注: footnote body)'),
    // cleanText 会按数学定界符去掉 `$`：宏值 A\&B $& $1 展开后正文应为 "A&B & 1"（且不残留 \mymac 或被替换模式吞掉）
    macro_dollar_literal: body.includes('A&B & 1') && !body.includes('mymac'),
    section_kind_tex_removed: typeof tex.sectionKindTex === 'undefined',
    authorsRaw: doc.meta.authorsRaw,
  };
  const up = await imp.importUpload({ filename: 'probe.tex', data: Buffer.from(src, 'utf8') }, { title: 'Probe Tex Paper' });
  out.tex.import_authors = up.paper?.authors;
}

// ---------- BL-29 纯函数：compiler / fake / digest / llm / sources ----------
{
  const { compile } = await import(mod('server/pipeline/compiler.mjs'));
  out.compiler = { clamped: compile([], 100).ledger.budget, normal: compile([], 50000).ledger.budget };

  const { fakeResult } = await import(mod('server/llm/fake.mjs'));
  const fx = fakeResult({ nodeKey: 'block03', schema: { fields: { points: 'string[]：3–5 条要点', tags: 'string[]：2–5 个标签', oldfmt: '[a, b]', note: 'string：一句说明', flag: '布尔' } } });
  out.fake = { points: fx.points, tags: fx.tags, oldfmt: fx.oldfmt, note: fx.note, flag: fx.flag };

  const { digestContext } = await import(mod('server/tracker/digest.mjs'));
  const full = digestContext({ title: 'T', abstract: 'A', authors: ['X'], year: 2024 });
  const bare = digestContext({ title: 'OnlyTitle', abstract: '' });
  out.digest = { full, has_blank_before_abstract: full.includes('\n\n摘要：\nA'), no_leading_blank: !full.startsWith('\n'), bare };

  const llm = await import(mod('server/llm/index.mjs'));
  const rs = llm.routerState();
  out.llm = { keys: Object.keys(rs), mode: rs.mode, mode_fn: llm.mode(), counts_sum: (rs.high + rs.low + rs.medium) === rs.models.length, providers: rs.providers, enabledProviders: rs.enabledProviders, active_len: llm.activeModels().length };

  const sources = await import(mod('server/tracker/sources.mjs'));
  const mk = (doi) => sources.normalizeOpenAlex({ doi, authorships: [], primary_location: {} }, 'test', []);
  out.sources = {
    upper: mk('https://doi.org/10.48550/arXiv.2401.12345').arxiv_id,
    lower: mk('https://doi.org/10.48550/arxiv.2401.12345v2').arxiv_id,
    mixed: mk('10.48550/ARXIV.2401.99999').arxiv_id,
    triage_empty_labs: sources.triageCandidate({ title: 'A sufficiently long paper title', authors: [], affiliations: [] }, []).status,
  };

  // BL-26 备份：缺失附件必须记入 manifest.missing_files，而不是静默跳过
  const backup = await import(mod('server/export/backup.mjs'));
  const upP = await (await import(mod('server/ingest/import.mjs'))).importUpload({ filename: 'missing.pdf', data: Buffer.from('%PDF-1.4\nmock\n%%EOF\n', 'latin1') }, { title: 'Missing Attachment Probe' });
  const pid = upP.paper.id;
  fs.unlinkSync(path.join(process.env.PAPERFLOW_DATA, 'pdfs', pid + '.pdf'));
  const zipBuf = backup.backupZip();
  const require = createRequire(path.join(REPO, 'package.json'));
  const { unzipSync, strFromU8 } = require('fflate');
  const files = unzipSync(new Uint8Array(zipBuf));
  const manifest = JSON.parse(strFromU8(files['manifest.json']));
  out.backup = { has_missing_field: Array.isArray(manifest.missing_files), missing: manifest.missing_files, files_in_manifest: manifest.files.length };
}

// ---------- BL-26/29 API 行为（独立 data-g6api + 服务进程） ----------
{
  const { startServer, waitUp, stop, req } = await import('./lib.mjs');
  const s = startServer('g6api', 39123);
  try {
    await waitUp(s);
    const cols = await req(s, 'GET', '/api/collections');
    const builtin = await req(s, 'GET', '/api/skills/literature-deep-reading');
    const postSkill = await req(s, 'POST', '/api/skills', { id: 'literature-deep-reading', name: 'hijack', body: '---\nname: hijack\n---\n# hijack' });
    const afterSkill = await req(s, 'GET', '/api/skills/literature-deep-reading');
    const graphNeg = await req(s, 'GET', '/api/graph?limit=-5');
    const runsNeg = await req(s, 'GET', '/api/runs?limit=-3');
    const tasksNeg = await req(s, 'GET', '/api/agent/tasks?limit=-1');
    const itemsNeg = await req(s, 'GET', '/api/tracker/items?size=-4');
    const stats = await req(s, 'GET', '/api/stats');
    const col = await req(s, 'POST', '/api/collections', { name: 'G6 测试集合' });
    const cid = col.json?.id;
    out.api = {
      collections_ok: cols.status === 200 && Array.isArray(cols.json) && cols.json.every(c => typeof c.n === 'number'),
      builtin_before: builtin.status === 200,
      post_builtin_status: postSkill.status,
      builtin_name_after: afterSkill.json?.name,
      builtin_protected: postSkill.status === 400 && afterSkill.json?.name === builtin.json?.name,
      graph_neg_status: graphNeg.status,
      runs_neg_status: runsNeg.status,
      tasks_neg_status: tasksNeg.status,
      items_neg_status: itemsNeg.status,
      stats_status: stats.status,
      stats_pdfsMB_type: typeof stats.json?.storage?.pdfsMB,
      stats_pdfsMB: stats.json?.storage?.pdfsMB,
      collection_created: !!cid,
    };
  } catch (e) { out.api_error = e.stack || String(e); }
  await stop(s);
}

fs.writeFileSync(path.join(WORK, 'probes', 'g6.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
