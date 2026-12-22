// MathUniverse 展示同步（R5-4）：PaperFlow 库是唯一事实源，main.html 的 db-data（aiFrontier/aiTimeline/claimLog/
// materials/events）与 materials/<paper_id>.html 全部从当前数据库生成；不再维护第二份数据或手工复制的 materials。
//   · 单源：事件台账 tracker_events(verified) + 里程碑 + papers + briefs + 编辑层 overrides.json（只改措辞/精选集，不改事实）
//   · 增量：buildAiProgress → injectIntoMainHtml 比对内容，无变化不写盘；materials 只写有变化的页，并清理当前集合之外的残留
//   · 目标目录：默认 <ROOT>/math-universe（由服务端 /math-universe/* 直接提供展示）；可用设置 mathuniverse.dir 覆盖
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { Marked } from 'marked';
import { ROOT, TMP_DIR, q, q1, getSetting, setSetting } from './db.mjs';

export const MATH_URL = '/math-universe/main.html';
export const mathDir = () => {
  const v = String(getSetting('mathuniverse.dir', '') || '').trim();
  if (!v) {
    // 隔离数据目录（测试 / 探针通过 PAPERFLOW_DATA 指向临时目录）时，默认输出也落在该数据目录下，
    // 避免后台同步越过隔离边界改写仓库里被 git 跟踪的 math-universe/（同时保证探针互不污染）。
    const envData = process.env.PAPERFLOW_DATA ? path.resolve(process.env.PAPERFLOW_DATA) : '';
    if (envData && envData !== path.join(ROOT, 'data')) return path.join(envData, 'math-universe');
    return path.join(ROOT, 'math-universe');
  }
  return path.isAbsolute(v) ? v : path.resolve(ROOT, v);
};

const J = (v, d) => { if (v == null) return d; if (typeof v !== 'string') return v; try { return JSON.parse(v); } catch { return d; } };
const esc = (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

// verification 六档 → main.html 四级状态（FSTAT: verified / machine / review / claim）；retracted 保留但标为 claim
const VERIF = { certified: ['verified', '社区认证'], lean: ['machine', 'Lean/机器验证通过'], review: ['review', '专家/委员会审阅中'], preprint: ['claim', '预印本待验证'], unverified: ['claim', '未验证声明'], retracted: ['claim', '部分撤回 / 有争议'] };
const KIND = { claim: '公布', verify: '验证', review: '审阅', readable: '可读材料', dispute: '争议', retract: '撤回' };

const ymd = (d) => { const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(String(d || '')); return m ? { y: m[1], m: m[2] ? +m[2] : 6, d: m[3] ? +m[3] : 0 } : null; };
const fmtY = (d) => { const p = ymd(d); return p ? (p.d ? `${p.y}.${p.m}.${p.d}` : `${p.y}.${p.m}`) : String(d || ''); };
const kOf = (d) => { const p = ymd(d); return p ? +(p.y + String(p.m).padStart(2, '0') + String(p.d || 0).padStart(2, '0')) : 0; };

// 里程碑 label → main.html 时间线的「标题 + 详情」：
// 短句整体作标题；长句优先在 8..60 字内的第一个逗号/分号/句号处切分（冒号不算，如「SciAm：…」），
// 找不到合适标点才在 44 字处截断并把剩余部分放详情（不与标题重复）。
export function splitLabel(label) {
  const L = String(label || '').trim();
  if (L.length <= 44) return { t: L, d: null };
  let cut = -1; const re = /[，；。]/g; let m;
  while ((m = re.exec(L))) { if (m.index >= 8 && m.index <= 60) { cut = m.index; break; } }
  if (cut >= 8) { const d = L.slice(cut + 1).trim(); return { t: L.slice(0, cut), d: d || null }; }
  let c = 44; const sp = L.lastIndexOf(' ', 44); if (sp >= 28) c = sp;
  const d = L.slice(c).trim();
  return { t: L.slice(0, c).trimEnd() + '…', d: d || null };
}
const shortName = (p) => String(p || '').replace(/（[^）]*）/g, '').split(/\s*[+＋]\s*/)[0].trim().slice(0, 26) || String(p || '').slice(0, 26);

// 精读 markdown 渲染：与 export/index.mjs 同口径消毒（原文 HTML 一律转义、链接/图片只放行安全协议）
const mdSafe = new Marked({
  gfm: true, breaks: false,
  renderer: {
    html(token) { return esc(token.text); },
    link(token) {
      const href = String(token.href || '');
      const txt = this.parser.parseInline(token.tokens);
      if (!/^(https?:|mailto:|#|\/|\.)/i.test(href)) return txt;
      return `<a href="${esc(href)}" rel="noopener noreferrer" target="_blank">${txt}</a>`;
    },
    image(token) {
      const href = String(token.href || '');
      if (!/^(https?:|data:image\/)/i.test(href)) return esc(token.text || '');
      return `<img alt="${esc(token.text || '')}" src="${esc(href)}">`;
    },
  },
});

export const OVERRIDES_FILE = 'overrides.json';
export const LEGACY_OVERRIDES_FILE = 'ai-progress.overrides.json';
function readOverrides(dir) {
  for (const name of [OVERRIDES_FILE, LEGACY_OVERRIDES_FILE]) {
    const f = path.join(dir, name);
    if (fs.existsSync(f)) { try { return { file: name, data: JSON.parse(fs.readFileSync(f, 'utf8')) }; } catch (e) { console.error(`[mathuniverse] ${name} 解析失败（忽略）：`, e.message); } }
  }
  return { file: null, data: {} };
}

function milestonesOf(e) {
  return (J(e.milestones, []) || []).filter(m => m && m.date).map(m => ({ date: String(m.date), kind: m.kind || 'claim', label: String(m.label || '') })).sort((a, b) => a.date.localeCompare(b.date));
}
function sourcesOf(e) { return (J(e.sources, []) || []).filter(s => s && s.url); }
function primarySource(e) { const a = sourcesOf(e); return a.find(s => s.kind === 'primary') || a[0] || null; }

// 从当前数据库构建与历史 export-ai-progress.mjs 同格式的 ai-progress 负载 + 渲染材料页所需数据
export function buildAiProgress({ dir = mathDir() } = {}) {
  const ovrDoc = readOverrides(dir);
  const ovr = ovrDoc.data || {};
  const ovrFields = ovr.fields || {};
  const evs = q(`SELECT id, sort, problem, lead, ai, date, status, gap, verification, channel, sources, paper_ids, milestones, checked_at
    FROM tracker_events WHERE stage='verified' ORDER BY sort ASC, date DESC`);
  const byId = new Map(evs.map(e => [e.id, e]));
  const featuredIds = (Array.isArray(ovr.featured) && ovr.featured.length ? ovr.featured : evs.slice(0, 12).map(e => e.id)).filter(id => byId.has(id));

  // 精选事件关联材料
  const evPaperIds = new Map(); const matIds = new Set();
  for (const id of featuredIds) { const pids = (J(byId.get(id).paper_ids, []) || []).filter(Boolean); evPaperIds.set(id, pids); pids.forEach(p => matIds.add(p)); }
  const ph = (arr) => arr.map(() => '?').join(',');
  const ids = [...matIds];
  const paperRows = ids.length ? q(`SELECT id, title, title_zh, authors, year, venue, lab, arxiv_id, doi, url, status, abstract, reading,
    json_extract(reading,'$.one_line') AS reading_one_line, CASE WHEN reading IS NOT NULL AND reading <> '' THEN 1 ELSE 0 END AS has_reading
    FROM papers WHERE id IN (${ph(ids)})`, ...ids) : [];
  const briefRows = ids.length ? q(`SELECT paper_id, one_line, points, why, caveats, tags, reviewer, updated_at FROM briefs WHERE paper_id IN (${ph(ids)})`, ...ids) : [];
  const pMap = new Map(paperRows.map(p => [p.id, p]));
  const bMap = new Map(briefRows.map(b => [b.paper_id, { ...b, points: J(b.points, []) || [], tags: J(b.tags, []) || [] }]));

  const materialOf = (p) => {
    const b = bMap.get(p.id);
    const ext = p.arxiv_id ? `https://arxiv.org/abs/${p.arxiv_id}` : p.doi ? `https://doi.org/${p.doi}` : (p.url || '');
    return {
      paper_id: p.id, title: p.title || p.id, title_zh: p.title_zh || '', year: p.year || null, venue: p.venue || '',
      arxiv_id: p.arxiv_id || null, doi: p.doi || null, url: ext,
      href: `materials/${p.id}.html`, status: p.status === 'read' ? 'read' : 'unread', has_reading: !!p.has_reading,
      events: featuredIds.filter(id => (evPaperIds.get(id) || []).includes(p.id)),
      one_line: b?.one_line || p.reading_one_line || '',
      brief: b ? { one_line: b.one_line, points: b.points, why: b.why, caveats: b.caveats, tags: b.tags, reviewer: b.reviewer, updated_at: b.updated_at } : null,
    };
  };
  const materials = ids.map(id => pMap.get(id)).filter(Boolean).map(materialOf);

  // frontier
  const frontier = featuredIds.map(id => {
    const e = byId.get(id); const f = ovrFields[id] || {};
    const ms = milestonesOf(e); const lastDate = ms.length ? ms[ms.length - 1].date : e.date;
    const [st, vlabel] = VERIF[e.verification] || ['claim', e.verification || '未验证'];
    const src = primarySource(e);
    const item = {
      eid: id,
      id: f.id || id.replace(/^ev_/, ''),
      name: f.name || e.problem,
      who: f.who || ([e.lead, e.ai].filter(Boolean).join(' × ') || '—'),
      when: f.when || ((e.date || '') + (lastDate && lastDate !== e.date ? ' · 最近更新 ' + lastDate : '')),
      status: f.status || st,
      what: f.what || e.status || '',
      verify: f.verify || `${vlabel} · 最近核验 ${String(e.checked_at || '').slice(0, 10)}`,
      gap: f.gap || e.gap || '',
      link: f.link !== undefined ? f.link : (src?.url || ''),
      src: f.src !== undefined ? f.src : (src?.label || ''),
      materials: materials.filter(m => m.events.includes(id)).length,
    };
    if (f.note) item.note = f.note;
    return item;
  });

  // timeline：精选事件 + 其余全部已核查事件的里程碑（按问题短名分组），去重后按时间升序
  let timeline = [];
  for (const id of featuredIds) {
    const e = byId.get(id); const src = shortName(e.problem);
    for (const m of milestonesOf(e)) { const sp = splitLabel(m.label); timeline.push({ y: fmtY(m.date), k: kOf(m.date), t: sp.t, d: sp.d, src }); }
  }
  const featSet = new Set(featuredIds);
  for (const e of evs) {
    if (featSet.has(e.id)) continue;
    const src = shortName(e.problem);
    for (const m of milestonesOf(e)) { const sp = splitLabel(m.label); timeline.push({ y: fmtY(m.date), k: kOf(m.date), t: sp.t, d: sp.d, src }); }
  }
  if (Array.isArray(ovr.timelineAdd)) timeline.push(...ovr.timelineAdd);
  const seenTl = new Set();
  timeline = timeline.filter(x => { const key = x.k + '|' + x.t; if (seenTl.has(key)) return false; seenTl.add(key); return true; }).sort((a, b) => (a.k - b.k) || String(a.y).localeCompare(String(b.y)));

  const claimLog = [];
  for (const e of evs) {
    for (const m of milestonesOf(e)) if (['claim', 'verify', 'review', 'retract', 'dispute'].includes(m.kind)) claimLog.push({ d: m.date, tag: KIND[m.kind] || m.kind, e: m.label, _k: kOf(m.date) });
  }
  claimLog.sort((a, b) => (b._k - a._k) || String(b.d).localeCompare(String(a.d)));
  const claimLogOut = claimLog.slice(0, 60).map(({ d, tag, e }) => ({ d, tag, e }));

  const events = evs.map(e => ({
    id: e.id, problem: e.problem, date: e.date || '', verification: e.verification || '', status: (VERIF[e.verification] || ['claim'])[0],
    channel: e.channel || '', lead: e.lead || '', ai: e.ai || '', checked_at: e.checked_at || '',
    milestones: milestonesOf(e).length, papers: (J(e.paper_ids, []) || []).length,
  }));

  const statusDate = evs.reduce((m, e) => { const d = String(e.checked_at || '').slice(0, 10); return d > m ? d : m; }, '');
  const payload = {
    meta: { statusDate, generatedAt: new Date().toISOString(), counts: { frontier: frontier.length, timeline: timeline.length, claimLog: claimLogOut.length, materials: materials.length, events: events.length } },
    frontier, timeline, claimLog: claimLogOut, materials, events,
  };
  const evShort = Object.fromEntries(featuredIds.map(id => [id, shortName(ovrFields[id]?.name || byId.get(id)?.problem || id)]));
  return { payload, papers: pMap, briefs: bMap, evShort, overridesFile: ovrDoc.file };
}

// 凭据防线：静态页是公开产物，导出数据里绝不能出现 token / key / api_key
const SECRET_RE = /gho_[A-Za-z0-9]{10,}|D9x6[A-Za-z0-9]{6,}|sk-[A-Za-z0-9]{16,}|"api_key"\s*:|"githubToken"\s*:|"openalexKey"\s*:/;
const DB_RE = /(<script type="application\/json" id="db-data">)([\s\S]*?)(<\/script>)/;

// 把 ai-progress 负载注入 main.html 的 db-data：只替换 aiFrontier/aiTimeline/claimLog/materials/events 与 meta
export function injectIntoMainHtml(html, prog) {
  if (SECRET_RE.test(JSON.stringify(prog))) throw new Error('导出数据中疑似包含密钥/凭据，已中止注入');
  const m = DB_RE.exec(html);
  if (!m) throw new Error('未找到 db-data 数据块');
  const db = JSON.parse(m[2]);
  const next = {
    ...db,
    meta: { ...db.meta, statusDate: prog.meta.statusDate, generatedAt: prog.meta.generatedAt, counts: prog.meta.counts },
    aiFrontier: prog.frontier, aiTimeline: prog.timeline, claimLog: prog.claimLog, materials: prog.materials, events: prog.events,
  };
  const counts = { frontier: prog.frontier.length, timeline: prog.timeline.length, claimLog: prog.claimLog.length, materials: prog.materials.length, events: prog.events.length };
  // 内容无变化不重写（generatedAt 每次不同，不能拿整段 JSON 比较）：保留原 generatedAt，返回 changed:false
  const same = db.meta?.statusDate === prog.meta.statusDate && JSON.stringify(db.meta?.counts || null) === JSON.stringify(prog.meta.counts)
    && ['aiFrontier', 'aiTimeline', 'claimLog', 'materials', 'events'].every(k => JSON.stringify(db[k] ?? null) === JSON.stringify(next[k]));
  if (same) return { html, changed: false, counts, hash: crypto.createHash('sha256').update(html).digest('hex').slice(0, 12) };
  const dataJson = JSON.stringify(next);
  const outHtml = html.slice(0, m.index) + m[1] + dataJson + m[3] + html.slice(m.index + m[0].length);
  const db2 = JSON.parse(DB_RE.exec(outHtml)[2]);
  for (const k of ['frontier', 'timeline', 'claimLog', 'materials', 'events']) {
    const got = { frontier: db2.aiFrontier.length, timeline: db2.aiTimeline.length, claimLog: db2.claimLog.length, materials: (db2.materials || []).length, events: (db2.events || []).length }[k];
    if (got !== prog.meta.counts[k]) throw new Error(`注入后 ${k} 条数不一致：${got} vs ${prog.meta.counts[k]}`);
  }
  if (!Array.isArray(db2.branches) || !Array.isArray(db2.millennium) || !Array.isArray(db2.verifyLinks)) throw new Error('原有键丢失');
  const hash = crypto.createHash('sha256').update(outHtml).digest('hex').slice(0, 12);
  return { html: outHtml, changed: outHtml !== html, counts, hash };
}

// 单篇材料静态页（与历史 export-ai-progress 输出同结构）
// 渲染结果按输入哈希缓存（39 页里多数单次同步不变；markdown parse 24 篇曾占 ~160ms）
const materialCache = new Map();
export function materialPageHtml(p, brief, evNames) {
  const cacheKey = crypto.createHash('sha256').update(JSON.stringify([p.id, p.title, p.title_zh, p.year, p.venue, p.arxiv_id, p.doi, p.url, p.status, p.lab, p.authors, p.abstract, p.reading, brief, evNames])).digest('hex');
  if (materialCache.has(cacheKey)) return materialCache.get(cacheKey);
  const html = materialPageHtmlBuild(p, brief, evNames);
  if (materialCache.size >= 300) materialCache.delete(materialCache.keys().next().value);
  materialCache.set(cacheKey, html);
  return html;
}
function materialPageHtmlBuild(p, brief, evNames) {
  const reading = J(p.reading, null);
  let readingHtml = '';
  if (reading?.markdown) { try { readingHtml = mdSafe.parse(String(reading.markdown)); } catch { readingHtml = `<pre>${esc(reading.markdown)}</pre>`; } }
  const b = brief;
  const briefHtml = b ? `
  <section class="card brief">
    <h2>速读（${b.reviewer === 'model' ? '模型' : 'Agent'}）</h2>
    <p class="lead">${esc(b.one_line)}</p>
    ${b.points?.length ? `<ul>${b.points.map(x => `<li>${esc(x)}</li>`).join('')}</ul>` : ''}
    ${b.why ? `<p><b>为什么值得关注：</b>${esc(b.why)}</p>` : ''}
    ${b.caveats ? `<p class="muted"><b>存疑：</b>${esc(b.caveats)}</p>` : ''}
    ${b.tags?.length ? `<p class="tags">${b.tags.map(t => `<span>${esc(t)}</span>`).join('')}</p>` : ''}
    <p class="muted small">${esc(b.reviewer || 'agent')} · ${esc(String(b.updated_at || '').slice(0, 16).replace('T', ' '))}</p>
  </section>` : '';
  const authors = (Array.isArray(p.authors) ? p.authors : J(p.authors, []) || []).slice(0, 8).join('、');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(p.title_zh || p.title || p.id)} · 材料</title>
<style>
:root{--bg:#0b0d11;--panel:#14181f;--ink:#e9e4d8;--ink2:#a8a296;--line:#242a35;--teal:#4fd1c5;--gold:#d8b45a;--red:#d97b6c}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.8 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif}
.wrap{max-width:860px;margin:0 auto;padding:26px 22px 60px}
a{color:var(--teal)}.back{font-size:13px;color:var(--ink2);text-decoration:none}
h1{font-size:24px;line-height:1.35;margin:14px 0 6px}h2{font-size:16px;margin:0 0 10px;color:var(--gold)}
.sub{color:var(--ink2);font-size:20px;font-weight:600;margin-bottom:6px}
.meta{color:var(--ink2);font-size:13px;margin:8px 0 18px}
.card{background:var(--panel);border:1px solid var(--line);border-radius:12px;padding:18px 22px;margin:16px 0}
.lead{font-size:16px;color:var(--ink);margin:0 0 8px}
.muted{color:var(--ink2)}.small{font-size:12px}
.tags span{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:1px 9px;margin:2px 6px 2px 0;font-size:12px;color:var(--ink2)}
.links a{margin-right:14px;font-size:13px}
.md h1{font-size:20px;border-bottom:1px solid var(--line);padding-bottom:6px;margin-top:26px}.md h2{font-size:17px;color:var(--teal);margin-top:20px}
.md h3{font-size:15px;color:var(--gold)}.md blockquote{border-left:3px solid var(--teal);margin:10px 0;padding:4px 12px;color:var(--ink2);background:#11151b}
.md table{border-collapse:collapse;width:100%;font-size:13px}.md th,.md td{border:1px solid var(--line);padding:5px 8px;text-align:left}
.md code{background:#1a1f28;padding:1px 5px;border-radius:4px}.md img{max-width:100%}.md pre{overflow:auto;background:#10141a;padding:10px;border-radius:8px}
.note{border-left:3px solid var(--gold);padding:6px 12px;color:var(--ink2);font-size:13px;margin:10px 0}
.abstr{white-space:pre-wrap;color:var(--ink2);font-size:14px}
</style></head><body><div class="wrap">
<a class="back" href="../main.html#/frontier">← 返回 数学宇宙 · AI 前沿追踪</a>
<h1>${esc(p.title_zh || p.title || p.id)}</h1>
${p.title_zh && p.title ? `<div class="sub">${esc(p.title)}</div>` : ''}
<div class="meta">${esc(authors)}${p.year ? ' · ' + esc(p.year) : ''}${p.venue ? ' · ' + esc(p.venue) : ''}${p.lab ? ' · ' + esc(p.lab) : ''}${evNames.length ? ' · 关联进展：' + esc(evNames.join(' / ')) : ''}${p.status === 'read' ? ' · 已精读' : ''}</div>
<div class="links">${p.arxiv_id ? `<a href="https://arxiv.org/abs/${esc(p.arxiv_id)}" target="_blank" rel="noopener noreferrer">arXiv:${esc(p.arxiv_id)}</a>` : ''}${p.doi ? `<a href="https://doi.org/${esc(p.doi)}" target="_blank" rel="noopener noreferrer">DOI:${esc(p.doi)}</a>` : ''}${p.url ? `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">原文链接</a>` : ''}</div>
${briefHtml}
${!brief && !readingHtml ? `<div class="note">尚未生成速读（Agent 只读）或精读报告；以下为原始摘要与元数据。</div>` : ''}
${p.abstract ? `<section class="card"><h2>摘要（原文）</h2><div class="abstr">${esc(p.abstract)}</div></section>` : ''}
${readingHtml ? `<section class="card"><h2>精读报告（PaperFlow 18 节点管线产出）</h2><div class="md">${readingHtml}</div><p class="muted small">生成：${esc(String(reading.generated_at || '').slice(0, 16).replace('T', ' '))} · 得分 / 质检见 paperflow 论文页</p></section>` : ''}
<p class="muted small">由 PaperFlow 台账生成 · 文件 materials/${esc(p.id)}.html</p>
</div></body></html>`;
}

function writeIfChanged(file, content, force) {
  if (!force && fs.existsSync(file)) { try { if (fs.readFileSync(file, 'utf8') === content) return false; } catch {} }
  fs.writeFileSync(file + '.tmp', content, 'utf8'); fs.renameSync(file + '.tmp', file); return true;
}

// 备份只放系统临时目录（不进被展示的 math-universe/，避免目录里堆积 main.html.bak-* 形成第二份数据）
function backupFile(dir, html) {
  try {
    const bdir = path.join(TMP_DIR, 'mathuniverse-backups');
    fs.mkdirSync(bdir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const f = path.join(bdir, `main-${stamp}.html`);
    fs.writeFileSync(f, html, 'utf8');
    const old = fs.readdirSync(bdir).filter(x => /^main-.*\.html$/.test(x)).sort();
    for (const x of old.slice(0, Math.max(0, old.length - 3))) { try { fs.unlinkSync(path.join(bdir, x)); } catch {} }
    return f;
  } catch { return null; }
}

export function mathStatus() {
  const dir = mathDir();
  return {
    dir, url: MATH_URL, main: fs.existsSync(path.join(dir, 'main.html')),
    autoSync: getSetting('mathuniverse.autoSync', true) !== false,
    overrides: fs.existsSync(path.join(dir, OVERRIDES_FILE)) ? OVERRIDES_FILE : (fs.existsSync(path.join(dir, LEGACY_OVERRIDES_FILE)) ? LEGACY_OVERRIDES_FILE : null),
    lastSync: getSetting('mathuniverse.lastSync', null),
  };
}

// 展示数据签名（R8-P1-05）：无变化时跳过 build/render/写入与 lastSync 落盘。
// 覆盖：visible events 聚合、被关联论文/briefs 更新时间与计数、overrides 文件、(main.html/materials 目录状态)。
function fileStamp(f) { try { const s = fs.statSync(f); return `${s.mtimeMs}:${s.size}`; } catch { return '-'; } }
function dirStamp(dir) {
  try { return fs.readdirSync(dir).filter(f => f.endsWith('.html')).sort().map(f => f + ':' + fileStamp(path.join(dir, f))).join('|'); } catch { return '-'; }
}
function mathSignature(D) {
  const ev = q1(`SELECT COUNT(*) c, COALESCE(MAX(updated_at),'') mu,
    COALESCE(SUM(LENGTH(COALESCE(problem,''))+LENGTH(COALESCE(lead,''))+LENGTH(COALESCE(ai,''))+LENGTH(COALESCE(status,''))+LENGTH(COALESCE(gap,''))+LENGTH(COALESCE(verification,''))+LENGTH(COALESCE(channel,''))+LENGTH(COALESCE(date,''))+LENGTH(COALESCE(sources,''))+LENGTH(COALESCE(milestones,''))+LENGTH(COALESCE(paper_ids,''))),0) ls
    FROM tracker_events WHERE stage='verified'`);
  const br = q1('SELECT COUNT(*) c, COALESCE(MAX(updated_at),\'\') mu FROM briefs');
  let p = { c: 0, mu: '', ls: 0 };
  try { p = q1(`SELECT COUNT(*) c, COALESCE(MAX(p.updated_at),'') mu,
      COALESCE(SUM(LENGTH(COALESCE(p.title,''))+LENGTH(COALESCE(p.title_zh,''))+LENGTH(COALESCE(p.authors,''))+LENGTH(COALESCE(p.venue,''))+LENGTH(COALESCE(p.status,''))+LENGTH(COALESCE(p.reading,''))+LENGTH(COALESCE(p.abstract,''))+COALESCE(p.year,0)),0) ls
      FROM papers p WHERE p.id IN (SELECT DISTINCT value FROM tracker_events, json_each(tracker_events.paper_ids) WHERE stage='verified' AND paper_ids IS NOT NULL AND json_valid(paper_ids))`); } catch { p = { c: -1, mu: String(Date.now()), ls: 0 }; }
  const ovr = [OVERRIDES_FILE, LEGACY_OVERRIDES_FILE].map(f => f + '=' + fileStamp(path.join(D, f))).join(',');
  return crypto.createHash('sha256').update(JSON.stringify({
    ev, br, p, ovr,
    main: fileStamp(path.join(D, 'main.html')),
    mats: dirStamp(path.join(D, 'materials')),
    legacy: fs.existsSync(path.join(D, 'ai-progress.json')),
  })).digest('hex').slice(0, 24);
}
// 数据变化后去抖触发（替代每分钟 tick 无条件同步）。
// R8 部署验证：真实 1.5GB 库首次同步（全量 build/render/写 39 页 + 凭据扫描）可阻塞事件循环约 19s，改为独立 worker 线程执行。
let _mathTimer = null;
let _mathWorker = null;
let _mathAgain = false;
function runMathSyncWorker() {
  if (_mathWorker) { _mathAgain = true; return; }
  const w = new Worker(new URL('./math-worker.mjs', import.meta.url), { workerData: { manual: false } });
  _mathWorker = w;
  w.on('message', (m) => { if (m && !m.ok) console.error('[mathuniverse] scheduled sync', m.error); });
  w.on('error', (e) => console.error('[mathuniverse] scheduled sync', e.message));
  w.on('exit', () => {
    if (_mathWorker === w) _mathWorker = null;
    if (_mathAgain) { _mathAgain = false; runMathSyncWorker(); }
  });
  w.unref?.();
}
export function scheduleMathSync(ms = 2500) {
  if (_mathWorker) { _mathAgain = true; return; }
  if (_mathTimer) return;
  _mathTimer = setTimeout(() => {
    _mathTimer = null;
    runMathSyncWorker();
  }, ms);
  _mathTimer.unref?.();
}

// 单源同步：force=true 强制重写 main.html 与全部材料页并清理残留；manual=true 时忽略 autoSync 开关（手动触发）
export function syncMathUniverse({ force = false, manual = false, dir } = {}) {
  if (!manual && !force && getSetting('mathuniverse.autoSync', true) === false) return { skipped: 'auto-sync-off' };
  const D = dir || mathDir();
  const mainFile = path.join(D, 'main.html');
  if (!fs.existsSync(mainFile)) return { skipped: 'no-main', dir: D };
  if (!force) {
    const sigNow = mathSignature(D);
    if (getSetting('mathuniverse.sig', null) === sigNow) {
      const last = getSetting('mathuniverse.lastSync', null) || {};
      return {
        ok: true, skipped: 'unchanged', synced: false, at: new Date().toISOString(), dir: D, url: MATH_URL, force: false,
        changed: false, pages: 0, pruned: 0, removedJson: false, backup: null, counts: last.counts, hash: last.hash,
      };
    }
  }
  const prog = buildAiProgress({ dir: D });
  const before = fs.readFileSync(mainFile, 'utf8');
  const inj = injectIntoMainHtml(before, prog.payload);
  let backup = null, mainChanged = false, pages = 0, pruned = 0, removedJson = false;
  if (inj.changed || force) {
    if (inj.changed) backup = backupFile(D, before);
    const tmp = mainFile + '.tmp'; fs.writeFileSync(tmp, inj.html, 'utf8'); fs.renameSync(tmp, mainFile);
    mainChanged = inj.changed;
  }
  const matDir = path.join(D, 'materials');
  fs.mkdirSync(matDir, { recursive: true });
  const valid = new Set();
  for (const m of prog.payload.materials) {
    const p = prog.papers.get(m.paper_id); if (!p) continue;
    const evNames = [...new Set((m.events || []).map(id => prog.evShort[id]).filter(Boolean))];
    const name = m.paper_id + '.html'; valid.add(name);
    if (writeIfChanged(path.join(matDir, name), materialPageHtml(p, m.brief, evNames), force)) pages++;
  }
  // 清理不属于当前 materials 集合的残留材料页（例如历史上手工复制进来、已不在精选事件关联里的页面）
  for (const f of fs.readdirSync(matDir)) {
    if (!f.endsWith('.html') || valid.has(f)) continue;
    try { fs.unlinkSync(path.join(matDir, f)); pruned++; } catch {}
  }
  // 旧脚本在产品目录里留下的 ai-progress.json 是第二份数据，统一移除（main.html 已内嵌同一份数据）
  const legacyJson = path.join(D, 'ai-progress.json');
  if (fs.existsSync(legacyJson)) { try { fs.unlinkSync(legacyJson); removedJson = true; } catch {} }
  const summary = {
    ok: true, synced: true, at: new Date().toISOString(), dir: D, url: MATH_URL, force: !!force,
    changed: mainChanged, pages, pruned, removedJson, backup, counts: prog.payload.meta.counts, hash: inj.hash,
  };
  setSetting('mathuniverse.lastSync', summary);
  setSetting('mathuniverse.sig', mathSignature(D));
  return summary;
}

export { ymd, fmtY, kOf, shortName };
