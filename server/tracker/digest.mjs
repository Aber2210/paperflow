// 轻量速读（digest）：每日更新的 AI 进展材料（含论文）不走 18 节点精读管线，
// 改为一条 agent 任务：只读题目 / 作者 / 摘要 / 元数据 → 返回结构化短评，存入 briefs 表。
// 动机：AI 进展材料每天新增数十篇，走管线每篇产生 18 个节点 + 数万字上下文 + 数百 KB 文档（docs 248MB），
// 历史 1,246 次 tracker-auto 只完成 6 篇；速读每篇约 2~3k tokens 输入、<1KB 存储，可日更批量处理。
import { q, q1, run, J, S, now, getSetting } from '../db.mjs';
import { createAgentTask, llmCall, routeFor } from '../llm/index.mjs';

// 北京时间当日 00:00 对应的 UTC ISO 串（与 tracker/index.mjs 的 bjMidnightISO 同口径，配额按北京时间切日）
export const bjDayStartISO = () => { const t = Date.now() + 8 * 3600e3; const m = t - (t % 864e5); return new Date(m - 8 * 3600e3).toISOString(); };

export const DIGEST_SYSTEM = [
  '你是科研速读助手。请只依据下面给出的标题、作者、年份、来源与摘要，写一段结构化的中文速读，用于「AI 进展」页面展示。',
  '规则：',
  '1) 只陈述材料中有依据的内容，不编造实验、数字、结论、作者机构；',
  '2) 摘要未提及的信息不要猜测，在 caveats 中如实说明「仅凭摘要无法确认」；',
  '3) 语言简洁、客观、中文（专有名词可保留英文）；',
  '4) 严格按输出要求返回一个 JSON 对象，不要代码块包裹、不要多余文字。',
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

export function saveBrief(paperId, data, reviewer = 'agent') {
  if (!paperId || !data) return false;
  const one_line = String(data.one_line || '').trim(); if (!one_line) return false;
  const points = Array.isArray(data.points) ? data.points.map(String).slice(0, 8) : [];
  const why = String(data.why || '').trim();
  const caveats = String(data.caveats || '').trim();
  const tags = Array.isArray(data.tags) ? data.tags.map(String).slice(0, 8) : [];
  const t = now();
  run(`INSERT INTO briefs(paper_id, one_line, points, why, caveats, tags, data, via, reviewer, created_at, updated_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT(paper_id) DO UPDATE SET one_line=excluded.one_line, points=excluded.points, why=excluded.why, caveats=excluded.caveats, tags=excluded.tags, data=excluded.data, via=excluded.via, reviewer=excluded.reviewer, updated_at=excluded.updated_at`,
    paperId, one_line, S(points), why, caveats, S(tags), S(data), 'agent', reviewer || 'agent', t, t);
  return true;
}

// 入队/生成速读任务（R5-3）：`routeFor('tracker') === 'model'` 时直接由低档模型生成并写入 briefs（不再积压 pending 任务）；
// Agent 模式（无模型 / Agent 会话租约有效 / tracker.agentOnly=true）仍生成 `digest` Agent 任务等待接管。
// 闸门（全部可在 tracker.schedule 里调）：
//   autoDigest（默认开，显式 false 才关）、digestPerRound（每轮最多 8）、maxDigestPending（Agent 模式待处理上限 24）、dailyDigestBudget（每日 30）。
// 选材优先级：今日新增 > 事件材料（event-materials）> 其余 tracker 论文；已精读（status=read）、已有 brief、已有待处理 digest 任务的跳过。
export async function pumpDigest() {
  const s = getSetting('tracker.schedule', {});
  if (s.autoDigest === false) return { created: 0, reason: '已关闭自动速读' };
  const mode = routeFor('tracker');
  const perRound = Math.max(1, +(s.digestPerRound ?? 8) || 8);
  const capPending = Math.max(1, +(s.maxDigestPending ?? 24) || 24);
  const dailyBudget = Math.max(0, +(s.dailyDigestBudget ?? 30) || 30);
  const dayStart = bjDayStartISO();
  const pending = q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'").c;
  // 模型模式：待处理 Agent 任务不再阻塞（旧任务由 cleanupPendingAgentTasks 清理），只受每日配额与本轮条数约束
  let room = mode === 'model' ? perRound : Math.min(perRound, capPending - pending);
  if (room <= 0) return { created: 0, mode, pending, capPending, reason: '速读任务待处理已达上限' };
  if (dailyBudget > 0) {
    const used = q1("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND created_at>=?", dayStart).c;
    if (used >= dailyBudget) return { created: 0, mode, pending, used, dailyBudget, reason: '今日速读配额已满' };
    room = Math.min(room, dailyBudget - used);
  }
  const rows = q(`SELECT p.id, p.title, p.title_zh, p.authors, p.year, p.venue, p.lab, p.arxiv_id, p.doi, p.url, p.abstract
    FROM papers p
    WHERE p.status<>'read'
      AND (p.source='tracker' OR p.collections LIKE '%"event-materials"%')
      AND NOT EXISTS (SELECT 1 FROM briefs b WHERE b.paper_id=p.id)
      AND NOT EXISTS (SELECT 1 FROM agent_tasks t WHERE t.paper_id=p.id AND t.node_key='digest' AND t.status='pending')
    ORDER BY (p.created_at>=?) DESC, (p.collections LIKE '%"event-materials"%') DESC, p.created_at DESC
    LIMIT ?`, dayStart, room);
  if (mode === 'model') {
    let created = 0; const errors = [];
    for (const p of rows) {
      try {
        const r = await llmCall({ nodeKey: 'digest', tier: 'low', system: DIGEST_SYSTEM, userTpl: '{{INPUT}}', items: [{ key: 'paper', title: '论文元数据与摘要', priority: 1, text: digestContext(p) }], maxTokens: 900, schema: DIGEST_SCHEMA });
        const v = r.data || {}; const oneLine = String(v.one_line || '').trim();
        if (!oneLine || !Array.isArray(v.points) || !String(v.why || '').trim()) { errors.push({ id: p.id, error: '速读结果缺必填字段' }); continue; }
        if (saveBrief(p.id, v, 'model')) created++;
      } catch (e) { errors.push({ id: p.id, error: String(e.message || e).slice(0, 160) }); break; } // 提供方失败（含预算熔断）停止本轮，避免连续失败
    }
    return { created, mode: 'model', scanned: rows.length, dailyBudget, ...(errors.length ? { errors } : {}) };
  }
  let created = 0;
  for (const p of rows) {
    try {
      createAgentTask({ runId: null, paperId: p.id, nodeKey: 'digest', title: `速读：${String(p.title_zh || p.title || p.id).slice(0, 48)}`, system: DIGEST_SYSTEM, contextText: digestContext(p), schema: DIGEST_SCHEMA });
      created++;
    } catch (e) { console.error('[digest]', e.message); }
  }
  return { created, mode: 'agent', pending: pending + created, dailyBudget, scanned: rows.length };
}

export function digestCounts() {
  const c = (sql, ...a) => q1(sql, ...a)?.c || 0;
  const s = getSetting('tracker.schedule', {});
  return {
    briefed: c('SELECT COUNT(*) c FROM briefs'),
    pending: c("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='pending'"),
    done: c("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND status='done'"),
    today: c("SELECT COUNT(*) c FROM agent_tasks WHERE node_key='digest' AND created_at>=?", bjDayStartISO()),
    dailyBudget: +(s.dailyDigestBudget ?? 30) || 0,
  };
}
