// 轻量速读（digest）：每日更新的 AI 进展材料（含论文）不走 18 节点精读管线，
// 只读题目 / 作者 / 摘要 / 元数据 → 返回结构化短评，存入 briefs 表。
// 动机：AI 进展材料每天新增数十篇，走管线每篇产生 18 个节点 + 数万字上下文 + 数百 KB 文档（docs 248MB），
// 历史 1,246 次 tracker-auto 只完成 6 篇；速读每篇约 2~3k tokens 输入、<1KB 存储，可日更批量处理。
import { q, q1, run, J, S, now, getSetting } from '../db.mjs';
import { createAgentTask, llmCall, routeFor, outputSpec } from '../llm/index.mjs';

// 北京时间当日 00:00 对应的 UTC ISO 串（与 tracker/index.mjs 的 bjMidnightISO 同口径，配额按北京时间切日）
export const bjDayStartISO = () => { const t = Date.now() + 8 * 3600e3; const m = t - (t % 864e5); return new Date(m - 8 * 3600e3).toISOString(); };

export const DIGEST_SYSTEM = [
  '你是科研速读助手。请只依据下面给出的标题、作者、年份、来源与摘要，写一段结构化的中文速读，用于「AI 进展」页面展示。',
  '规则：',
  '1) 只陈述材料中有依据的内容，不编造实验、数字、结论、作者机构；',
  '2) 摘要未提及的信息不要猜测，在 caveats 中如实说明「仅凭摘要无法确认」；',
  '3) 语言简洁、客观、中文（专有名词可保留英文）；',
  '4) 严格按输入末尾「输出要求」返回一个 JSON 对象，不要代码块包裹、不要多余文字。',
].join('\n');

export const DIGEST_SCHEMA = {
  type: 'json',
  required: ['one_line', 'points', 'why'],
  fields: {
    one_line: 'string：一句话说明这篇材料做了什么 / 发现了什么（中文，≤80 字）',
    points: 'string[]：3–5 条要点（中文，每条 ≤60 字）',
    why: 'string：为什么值得关注 / 与 AI 进展的关系（≤100 字）',
    caveats: 'string：可选。仅凭摘要无法确认、或需要正文才能判断之处',
    tags: 'string[]：2–5 个主题标签',
  },
  limits: { one_line: { target: 80, max: 120 }, why: { target: 100, max: 160 } },
};

// 模型模式 system prompt：必须把输出字段要求（outputSpec）一并交给模型；
// R5-3 曾漏传，模型返回自由格式 JSON 缺 one_line/points/why → 全部校验拒收 → 速读 0 产出且重复调用。
export function digestSystem() {
  return `${DIGEST_SYSTEM}\n\n## 输出要求\n${outputSpec(DIGEST_SCHEMA)}`;
}

// 纯函数：论文 → 速读任务输入（标题/作者/年份/来源/标识/摘要，摘要上限 6000 字符 ≈ 1800 tokens）
export function digestContext(p) {
  const authors = (Array.isArray(p.authors) ? p.authors : J(p.authors, []) || []).slice(0, 8).join('、');
  const ids = [p.arxiv_id ? `arXiv:${p.arxiv_id}` : '', p.doi ? `DOI:${p.doi}` : '', p.url || ''].filter(Boolean).join(' · ');
  const abstract = String(p.abstract || '').trim();
  // 头部元信息过滤空项；元信息与「摘要：」之间保留一个空行（原 filter 把刻意的空行也删了）
  const head = [
    `论文：${p.title_zh || p.title || '(无题)'}`,
    p.title && p.title_zh ? `英文标题：${p.title}` : '',
    authors ? `作者：${authors}` : '',
    [p.year, p.venue, p.lab].filter(Boolean).length ? `年份 / 来源：${[p.year, p.venue, p.lab].filter(Boolean).join(' · ')}` : '',
    ids ? `标识：${ids}` : '',
  ].filter(Boolean).join('\n');
  const tail = `摘要：\n${abstract ? abstract.slice(0, 6000) : '（无摘要；请仅基于标题与元数据给出保守速读，并在 caveats 说明信息有限）'}`;
  return head ? `${head}\n\n${tail}` : tail;
}

// 模型输出形状校验/归一化：缺一不可（one_line / 非空 points / why），caveats/tags 宽容默认空。
export function normalizeBriefData(data) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const one_line = String(data.one_line || '').trim();
  const points = Array.isArray(data.points) ? data.points.map(x => String(x || '').trim()).filter(Boolean).slice(0, 5) : [];
  const why = String(data.why || '').trim();
  if (!one_line || !points.length || !why) return null;
  const caveats = String(data.caveats || '').trim();
  const tags = Array.isArray(data.tags) ? data.tags.map(x => String(x || '').trim()).filter(Boolean).slice(0, 5) : [];
  return { one_line, points, why, caveats, tags };
}

export function saveBrief(paperId, data, reviewer = 'agent') {
  if (!paperId || !data) return false;
  const one_line = String(data.one_line || '').trim(); if (!one_line) return false;
  const points = Array.isArray(data.points) ? data.points.map(String).slice(0, 8) : [];
  const why = String(data.why || '').trim();
  const caveats = String(data.caveats || '').trim();
  const tags = Array.isArray(data.tags) ? data.tags.map(String).slice(0, 8) : [];
  const via = reviewer === 'model' ? 'model' : 'agent';
  const t = now();
  run(`INSERT INTO briefs(paper_id, one_line, points, why, caveats, tags, data, via, reviewer, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(paper_id) DO UPDATE SET one_line=excluded.one_line, points=excluded.points, why=excluded.why, caveats=excluded.caveats, tags=excluded.tags, data=excluded.data, via=excluded.via, reviewer=excluded.reviewer, updated_at=excluded.updated_at`,
    paperId, one_line, S(points), why, caveats, S(tags), S(data), via, reviewer || 'agent', t, t);
  return true;
}

// 单飞锁：LLM 调用单篇可能 10–50s，一回合 10 篇数分钟；此前 tick 每分钟重入同一批论文造成重复调用与额度浪费。
let pumping = false, pumpingMode = null, lastDigest = null;
const failUntil = new Map();
const FAIL_COOLDOWN_MS = 10 * 60 * 1000;

// 采集阶段（runScan/回填完成）与调度器 tick、手动 API 共用：同一时刻只跑一轮。
// 选材：已确认 tracker 论文 + 事件材料（event-materials）中未精读、无 brief、无 pending digest 任务的；
//       今日新增优先，其次事件材料，再按创建时间倒序（先消化每天新采集的内容，余量补历史）。
// 配额：模型模式按「今日实际写入 briefs 的条数」计；Agent 模式按「今日新建 digest 任务数」计；0 = 不限（默认 200）。
// 模型模式会取消无人领取的 pending digest 任务（当前无 Agent 会话）并由模型直接接手，不让队列堆积。
export async function pumpDigest() {
  const s = getSetting('tracker.schedule', {});
  if (s.autoDigest === false) return { created: 0, reason: '已关闭自动速读' };
  if (pumping) return { skipped: true, running: true, mode: pumpingMode, created: 0, reason: '速读进行中' };
  pumping = true;
  try { return await pumpDigestRun(s); }
  finally { pumping = false; pumpingMode = null; }
}

async function pumpDigestRun(s) {
  const mode = routeFor('tracker'); pumpingMode = mode;
  const perRound = Math.max(1, +(s.digestPerRound ?? 8) || 8);
  const capPending = Math.max(1, +(s.maxDigestPending ?? 24) || 24);
  const rawBudget = s.dailyDigestBudget;
  const dailyBudget = rawBudget === undefined || rawBudget === null || rawBudget === '' ? 200 : (Number.isFinite(+rawBudget) ? Math.max(0, +rawBudget) : 200);
  const dayStart = bjDayStartISO();

  // 模型模式：Agent 未在会话（否则 routeFor 为 agent），遗留的 pending digest 任务不会有人领取——取消并由模型接手（不再占队列/阻塞论文）
  let clearedPending = 0;
  if (mode === 'model') {
    clearedPending = q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'").c;
    if (clearedPending) run("UPDATE agent_tasks SET status='cancelled' WHERE node_key='digest' AND status='pending'");
  }
  const pending = q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'").c;
  const used = mode === 'model'
    ? q1("SELECT COUNT(*) c FROM briefs WHERE updated_at>=?", dayStart).c
    : q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND created_at>=?", dayStart).c;

  let room = mode === 'model' ? perRound : Math.min(perRound, capPending - pending);
  const done = (out) => { lastDigest = { at: now(), ...out, errors: out.errors?.length ? out.errors.slice(0, 3) : undefined }; return out; };
  if (room <= 0) return done({ created: 0, mode, pending, capPending, used, dailyBudget, ...(clearedPending ? { clearedPending } : {}), reason: '速读任务待处理已达上限' });
  if (dailyBudget > 0 && used >= dailyBudget) return done({ created: 0, mode, pending, used, dailyBudget, ...(clearedPending ? { clearedPending } : {}), reason: '今日速读配额已满' });
  if (dailyBudget > 0) room = Math.min(room, dailyBudget - used);

  // 选材分两步：内层只在覆盖索引 idx_papers_digest 上筛选/排序取 ≤room 个 id（不读 papers 大表），
  // 外层再按 id 取这几篇详情；此前单条 SELECT 多列 + ORDER BY 计算列会对 1.2 万候选逐行回表排序（实测 7.6s/次，每 60s tick 一次）。
  const rows = q(`SELECT p.id, p.title, p.title_zh, p.authors, p.year, p.venue, p.lab, p.arxiv_id, p.doi, p.url, p.abstract
    FROM papers p JOIN (
      SELECT p2.id pid, (p2.created_at>=?) isToday, (p2.collections LIKE '%"event-materials"%') ev, p2.created_at ca
      FROM papers p2
      WHERE p2.status<>'read'
        AND ((p2.source='tracker' AND p2.tracker_status='confirmed') OR p2.collections LIKE '%"event-materials"%')
        AND NOT EXISTS (SELECT 1 FROM briefs b WHERE b.paper_id=p2.id)
        AND NOT EXISTS (SELECT 1 FROM agent_tasks t WHERE t.paper_id=p2.id AND t.node_key='digest' AND t.status='pending')
      ORDER BY isToday DESC, ev DESC, ca DESC
      LIMIT ?
    ) x ON p.id=x.pid
    ORDER BY x.isToday DESC, x.ev DESC, x.ca DESC`, dayStart, room);
  if (!rows.length) return done({ created: 0, mode, pending, scanned: 0, used, dailyBudget, ...(clearedPending ? { clearedPending } : {}) });

  if (mode === 'model') {
    let created = 0; const errors = [];
    for (const p of rows) {
      if ((failUntil.get(p.id) || 0) > Date.now()) continue;
      let r;
      try {
        r = await llmCall({ nodeKey: 'digest', tier: 'low', system: digestSystem(), userTpl: '{{INPUT}}', items: [{ key: 'paper', title: '论文元数据与摘要', priority: 1, text: digestContext(p) }], maxTokens: 1600, schema: DIGEST_SCHEMA });
      } catch (e) { errors.push({ id: p.id, error: String(e.message || e).slice(0, 160) }); break; } // 提供方失败（含预算熔断/RPM）停止本轮，避免连续失败
      const v = normalizeBriefData(r.data);
      if (!v) { failUntil.set(p.id, Date.now() + FAIL_COOLDOWN_MS); errors.push({ id: p.id, error: '速读结果缺必填字段 one_line/points/why' }); continue; }
      try { if (saveBrief(p.id, v, 'model')) { created++; failUntil.delete(p.id); } }
      catch (e) { errors.push({ id: p.id, error: String(e.message || e).slice(0, 160) }); break; }
    }
    return done({ created, mode: 'model', scanned: rows.length, used: used + created, dailyBudget, ...(clearedPending ? { clearedPending } : {}), ...(errors.length ? { errors } : {}) });
  }

  let created = 0;
  for (const p of rows) {
    try {
      createAgentTask({ runId: null, paperId: p.id, nodeKey: 'digest', title: `速读：${String(p.title_zh || p.title || p.id).slice(0, 48)}`, system: DIGEST_SYSTEM, contextText: digestContext(p), schema: DIGEST_SCHEMA });
      created++;
    } catch (e) { console.error('[digest]', e.message); }
  }
  return done({ created, mode: 'agent', pending: q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'").c, scanned: rows.length, used: used + created, dailyBudget });
}

export function digestCounts() {
  const c = (sql, ...a) => q1(sql, ...a)?.c || 0;
  const s = getSetting('tracker.schedule', {});
  const rawBudget = s.dailyDigestBudget;
  const dailyBudget = rawBudget === undefined || rawBudget === null || rawBudget === '' ? 200 : (Number.isFinite(+rawBudget) ? Math.max(0, +rawBudget) : 200);
  const dayStart = bjDayStartISO();
  return {
    briefed: c('SELECT COUNT(*) c FROM briefs'),
    pending: c("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'"),
    done: c("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='done'"),
    today: c('SELECT COUNT(*) c FROM briefs WHERE updated_at>=?', dayStart),
    remainingToday: c(`SELECT COUNT(*) c FROM papers p
      WHERE p.status<>'read'
        AND ((p.source='tracker' AND p.tracker_status='confirmed') OR p.collections LIKE '%"event-materials"%')
        AND p.created_at>=?
        AND NOT EXISTS (SELECT 1 FROM briefs b WHERE b.paper_id=p.id)
        AND NOT EXISTS (SELECT 1 FROM agent_tasks t WHERE t.paper_id=p.id AND t.node_key='digest' AND t.status='pending')`, dayStart),
    dailyBudget,
    running: pumping,
    last: lastDigest,
  };
}
