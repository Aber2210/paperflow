// G7 复验（整改新增探针）：BL-34 历史候选 11 项复核修复的行为/静态核对
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { WORK, REPO, mod } from './lib.mjs';


const read = (p) => fs.readFileSync(path.join(REPO, p), 'utf8');
const out = {};
for (const d of ['data-g7', 'tmp-g7', 'data-g7api', 'tmp-g7api']) fs.rmSync(path.join(WORK, d), { recursive: true, force: true });
process.env.PAPERFLOW_DATA = path.join(WORK, 'data-g7');
process.env.PAPERFLOW_TMP = path.join(WORK, 'tmp-g7');

// ---------- S-6：TeX tar 条目名反斜杠 / ./ 规范化 ----------
{
  const { unpackSource } = await import(mod('server/ingest/tex.mjs'));
  const { gzipSync } = await import('node:zlib');
  const tarOne = (name, body) => {
    const b = Buffer.alloc(512 * 2);
    b.write(name, 0); b.write('0000644\0', 100);
    b.write(body.length.toString(8).padStart(11, '0') + '\0', 124);
    b[156] = 0x30; b.write('ustar', 257);
    body.copy(b, 512);
    return b;
  };
  const r = unpackSource(gzipSync(tarOne('dir\\main.tex', Buffer.from('\\section{A}\n', 'utf8'))), 'src.tar.gz');
  const r2 = unpackSource(gzipSync(tarOne('./sub/x.tex', Buffer.from('hello', 'utf8'))), 'src.tar.gz');
  out.tex_tar = {
    keys: Object.keys(r.files),
    backslash_normalized: Object.keys(r.files).includes('dir/main.tex'),
    dot_slash_stripped: Object.keys(r2.files).includes('sub/x.tex'),
  };
}

// ---------- S-7：events.cleanSources 纯过滤（经 saveEvent 落库） ----------
{
  const ev = await import(mod('server/tracker/events.mjs'));
  const e = ev.saveEvent({
    problem: 'G7 探针事件', date: '2026-12-21', stage: 'seed',
    sources: [
      { label: 'bad-js', url: 'javascript:alert(1)', kind: 'primary' },
      { label: 'bad-data', url: 'data:text/html,<script>1</script>' },
      { label: 'good', url: 'https://example.com/paper', kind: 'primary' },
      { label: 'ftp', url: 'ftp://example.com/x' },
    ],
  });
  out.events_sources = {
    saved: e.sources,
    only_https: e.sources.length === 1 && e.sources[0].url === 'https://example.com/paper' && e.sources[0].label === 'good',
  };
}

// ---------- S-2 / F-6 / F-7 / S-5 前端静态与服务端行为 ----------
{
  const ui = read('web/src/ui.jsx');
  const paper = read('web/src/pages/Paper.jsx');
  const main = read('web/src/main.jsx');
  const settings = read('web/src/pages/Settings.jsx');
  const tracker = read('web/src/pages/Tracker.jsx');
  const readme = read('README.md');
  const distDir = path.join(REPO, 'web/dist/assets');
  const distJs = fs.readdirSync(distDir).filter(f => /^index-.*\.js$/.test(f)).map(f => fs.readFileSync(path.join(distDir, f), 'utf8')).join('\n');
  out.static = {
    md_sanitized: /new Marked/.test(ui) && /renderer\s*:/.test(ui) && /html\s*\(/.test(ui) && /link\s*\(/.test(ui) && /image\s*\(/.test(ui) && /md\.parse/.test(ui),
    md_fallback_pre: /<pre>/.test(ui),
    paper_generic_markdown: /<Markdown src=\{reading\.generic/.test(paper),
    run_null_guard: /id !== 'null'/.test(main) && /运行不存在/.test(main),
    settings_run_id_guards: /x\.run_id &&/.test(settings) && /task\.run_id &&/.test(settings),
    tracker_safe_url: /const safeUrl = /.test(tracker) && /srcLinks\(ev\.sources\)/.test(tracker) && /srcLinks\(cur\.sources\)/.test(tracker) && /leanDocUrl\(fam\.leanDoc/.test(tracker),
    tracker_no_raw_url_href: !/href=\{s\.url\}/.test(tracker) && !/href=\{p\.url\}/.test(tracker) && !/href=\{p\.statementUrl\}/.test(tracker) && !/href=\{h\.url\}/.test(tracker) && !/window\.open\(p\.url/.test(tracker) && !/window\.open\(ev\.sources/.test(tracker),
    readme_post_next: /POST \/api\/agent\/next/.test(readme) && !/HTTP：`GET \/api\/agent\/next`/.test(readme),
    dist_rebuilt: distJs.includes('运行不存在') && distJs.includes('通用技能产出'),
  };
}

// ---------- S-5 POST /api/agent/next 正门 + GET 兼容；S-7 API 返回；npm test 密封 ----------
{
  const { startServer, waitUp, stop, req } = await import('./lib.mjs');
  const s = startServer('g7api', 39124);
  try {
    await waitUp(s);
    const dbp = new DatabaseSync(path.join(s.data, 'paperflow.sqlite'));
    const ins = dbp.prepare("INSERT INTO agent_tasks (id, paper_id, node_key, title, instruction, status, created_at) VALUES (?, 'p_probe', 'n1', 't', 'do it', 'pending', ?)");
    ins.run('t-g7-post', new Date().toISOString());
    ins.run('t-g7-get', new Date().toISOString());
    const postNext = await req(s, 'POST', '/api/agent/next?agent=probe-post');
    const getNext = await req(s, 'GET', '/api/agent/next?agent=probe-get');
    const emptyNext = await req(s, 'POST', '/api/agent/next?agent=probe-empty');
    dbp.close();
    const evPost = await req(s, 'POST', '/api/tracker/events', {
      problem: 'G7 API 探针事件', stage: 'seed',
      sources: [
        { label: 'xss', url: 'javascript:alert(1)', kind: 'primary' },
        { label: 'ok', url: 'https://example.org/ref', kind: 'verification' },
      ],
    });
    const led = await req(s, 'GET', '/api/tracker/event-ledger?q=' + encodeURIComponent('G7 API 探针事件'));
    const hit = (led.json?.items || []).find(x => x.problem === 'G7 API 探针事件');
    out.api = {
      post_next_status: postNext.status,
      post_next_claims: postNext.json?.id === 't-g7-post' && postNext.json?.claimed_by === 'probe-post',
      get_next_compat: getNext.status === 200 && getNext.json?.id === 't-g7-get' && getNext.json?.claimed_by === 'probe-get',
      post_next_empty: emptyNext.status === 200 && emptyNext.json?.task === null,
      post_event_status: evPost.status,
      event_sources_filtered: Array.isArray(evPost.json?.sources) && evPost.json.sources.length === 1 && evPost.json.sources[0].url === 'https://example.org/ref',
      ledger_hit_sources: hit?.sources || null,
    };
  } catch (e) { out.api_error = e.stack || String(e); }
  await stop(s);
}

// ---------- T-2：work-fixed 无 data 目录时跑 npm test（node --test）不应创建 data/ ----------
{
  const { spawnSync } = await import('node:child_process');
  const dataDir = path.join(REPO, 'data');
  const hadData = fs.existsSync(dataDir);
  const env = { ...process.env }; delete env.PAPERFLOW_DATA; delete env.PAPERFLOW_TMP;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ['--test', 'test/unit.test.mjs'], { cwd: REPO, env, encoding: 'utf8', timeout: 120000 });
  const outText = (r.stdout || '') + (r.stderr || '');
  const m = /# pass (\d+)[\s\S]*?# fail (\d+)/.exec(outText);
  out.npm_test = {
    had_data_dir_before: hadData,
    data_dir_created: !hadData && fs.existsSync(dataDir),
    status: r.status,
    pass: m ? +m[1] : null,
    fail: m ? +m[2] : null,
    ms: Date.now() - t0,
  };
}

fs.writeFileSync(path.join(WORK, 'probes', 'g7.json'), JSON.stringify(out, null, 2));
console.log(JSON.stringify(out, null, 2));
