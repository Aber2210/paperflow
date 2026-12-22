// 技能 → 工作流：把技能 Markdown 自动拆解为可视化工作流节点；提示词与设置的种子数据
import fs from 'node:fs';
import path from 'node:path';
import { q, q1, run, J, S, now, uid, ROOT } from './db.mjs';
import { LIMITS } from './llm/limits.mjs';

const SKILL_ID = 'literature-deep-reading';

// ---------- 技能 Markdown 解析 ----------
export function parseBlocks(body) {
  const re = /^### 板块 (\d+)：(.+?)（(.+?)）\s*$/gm;
  const marks = [...body.matchAll(re)];
  const blocks = [];
  marks.forEach((m, i) => {
    const start = m.index; const end = i + 1 < marks.length ? marks[i + 1].index : body.length;
    const sec = body.slice(start, end).split(/^## Phase 3/m)[0];
    const pages = /\*\*PPT 页数\*\*：\*\*(.+?)\*\*|\*\*PPT 页数\*\*：(.+)/.exec(sec);
    const template = /```markdown\n([\s\S]*?)```/.exec(sec)?.[1]?.trim() || '';
    const tipsRe = /\*\*(提取要点|图表解析要点|个性化分析要求|可复刻性评估框架)\*\*：([\s\S]*?)(?=\n\*\*|\n---|\n## |$)/g;
    const tips = [];
    for (const t of sec.matchAll(tipsRe)) tips.push({ name: t[1], text: t[2].replace(/^:?\s*/, '').trim() });
    const personal = /结合用户/.test(sec);
    blocks.push({ n: +m[1], title: m[2].trim(), en: m[3].trim(), pages: (pages?.[1] || pages?.[2] || '1 页').trim(), template, tips, personal, raw: sec.trim() });
  });
  return blocks;
}

export const SCHEMAS = {
  1: { markdown: '板块内容(Markdown)', title_zh: '标题中文翻译', venue: '期刊/会议/预印本平台', year: '年份', doi: 'DOI 或 null', first_author: '第一作者 — 机构', corresponding: '通讯作者 — 机构(无则 null)', affiliations: '主要机构列表', research_type: '综述 | 研究论文 | 个案报告 | 预印本 | 理论/证明类 | 系统与工具类 | 其他', type_reason: '类型判断依据', missing: '无法确认的信息列表' },
  2: { markdown: '板块内容', background: '研究背景(1-2句)', objective: '研究目的', core_points: '核心内容要点(3-5条)', missing: '[]' },
  3: { markdown: '板块内容', design: '研究设计/框架', data_collection: '数据/材料获取方法', analysis: '分析/实验/推导方法', tools: '工具与软件', missing: '[]' },
  4: { markdown: '板块内容', sample_type: '样本/数据集/对象类型', sample_size: '数量(原文表述)', na: '是否不适用', na_reason: '不适用原因', missing: '[]' },
  5: { markdown: '板块内容', period: '研究时间框架', milestones: '关键时间节点', na: '是否不适用', na_reason: '', missing: '[]' },
  6: { markdown: '板块内容(每图以 --- 分页)', figures: '[{id:"Figure 1", title_zh, chart_type, how_to_read, significance}]，必须覆盖清单中的每一个图表', covered: '已覆盖的图表数量', missing: '[]' },
  7: { markdown: '板块内容', findings: '核心发现(3-5条，每条1-2句)', significance: '学术/实践意义', missing: '[]' },
  8: { markdown: '板块内容', theory: '理论创新', method: '方法创新', application: '应用创新', rating: '总体创新评级 1-5 的整数', rating_reason: '评级理由', missing: '[]' },
  9: { markdown: '板块内容', author_stated: '作者自述局限', inferred: '未提及的潜在局限', impact: '对结论可靠性的影响', missing: '[]' },
  10: { markdown: '板块内容', overall: '可复刻 | 有条件可复刻 | 难以复刻', dimensions: '[{name, score(1-5整数), note}] 共5个维度', red_flags: '红灯信号', relation: '与用户研究的关联分析', lessons: '可借鉴要点', quotes: '[{en, zh, page}] 可引用金句(英文原文+中文翻译+页码)', missing: '[]' },
  11: { markdown: '板块内容', quick: '100字以内的快速解析', tips: '三要点(恰好3条，直接陈述结论)', insights: '对用户的研究启示(2-3条)', missing: '[]' },
};
// 哪些节点的哪些字段有长度硬上限。约束本身放进 schema（模型看不到 limits，只看到 fields 的文字描述），
// 由 server/llm/limits.mjs 在提交时校验；这样「文档里的软要求」与「校验里的硬规则」同源，不会两处漂移。
export const schemaText = (n) => {
  const s = { type: 'json', fields: SCHEMAS[n], required: ['markdown'] };
  const lim = LIMITS['block' + n] || LIMITS[n];
  if (lim) s.limits = lim;
  return JSON.stringify(s);
};

const ROLE = `你是一位跨领域的资深学术评审专家，擅长批判性阅读科学、技术、医学与数学论文，并把复杂研究转化为清晰、准确、适合汇报的要点。你严格遵守给定规范，忠于原文，不编造数据，不确定处明确标注。输出使用简体中文，专业术语与金句保留英文原文并附中文翻译。`;

const PROMPTS = {
  role: { name: '通用角色设定', tier: null, system: ROLE, user: '', notes: '所有 LLM 节点的角色前缀' },
  block: {
    name: '板块生成（1-11 通用）', tier: 'high',
    system: `{{ROLE}}

## 当前任务
为论文《{{TITLE}}》生成 PPT 大纲的【板块 {{N}}：{{BLOCK_TITLE}}】（建议页数：{{PAGES}}）{{PERSONAL}}

## 板块规范（来自技能 literature-deep-reading）
{{SPEC}}

## 输出格式
严格输出**一个 JSON 对象**（不要输出其它文字，不要用代码块包裹），字段：
{{SCHEMA}}

### 写作要求
- \`markdown\` 字段：以 "# " 开头的板块标题（保留规范中的 emoji）；以要点列表（-）为主，适合直接转为 PPT 条目；小节用 "## "；需要时使用 Markdown 表格。
- 忠于原文：所有结论、数值必须来自输入材料；材料中找不到的信息写"根据现有信息无法确认"，并加入 \`missing\`，不得编造。
- 标注证据位置：关键结论与数据后标注页码，格式（p.12）。
- 板块 6：必须逐个覆盖图表清单中的**每一个**图表，按论文出现顺序，每个图表单独一页并以 \`---\` 分隔；说明"如何看图"。
- 若该板块对本文不适用（如综述无样本量），在 markdown 中注明"不适用"并解释原因。
- 术语统一：同一概念全文使用同一译名。`,
    user: `以下是论文的结构化输入材料（已按上下文预算编译）：

{{INPUT}}`,
    notes: '变量：{{ROLE}} {{TITLE}} {{N}} {{BLOCK_TITLE}} {{PAGES}} {{PERSONAL}} {{SPEC}} {{SCHEMA}} {{INPUT}}',
  },
  map: {
    name: '分节精读 (Map)', tier: 'low',
    system: `{{ROLE}}

## 任务
下面是论文的一个原文分片。请进行**节段级精读**，输出结构化摘要（L1 层），供后续综合分析使用。只输出一个 JSON 对象，字段：
{"section":"节标题","purpose":"本节目的(1句)","key_points":["要点≤6条，每条1句，保留关键数值"],"evidence":[{"quote":"原文关键句(≤200字符，逐字)","page":页码或null}],"numbers":["关键数值/指标及其含义"],"figures":["引用到的图表编号"],"limitations":["作者或你察觉的局限线索"],"terms":["重要术语=中文译名"]}`,
    user: `论文：《{{TITLE}}》
分片：{{CHUNK_META}}

{{INPUT}}`,
    notes: '仅长论文（超过直通阈值）触发；变量 {{CHUNK_META}}',
  },
  critic: {
    name: 'QA 评审', tier: 'low',
    system: `{{ROLE}}

## 任务
你是质量审核员。对照技能的质量检查清单评审下面这份论文精读大纲，只输出 JSON：
{"pass":true/false,"score":0-100,"issues":[{"block":"block01…block11","severity":"major|minor","detail":"问题描述","fix":"修复建议"}]}
检查项：板块完整性、图表完整性（清单中的每个图表是否都解析）、文献类型标注、缺失信息处理、个性化分析（板块10-11是否结合用户研究背景）、金句标注（英文金句是否附中文翻译和页码）、PPT 适用性（以要点为主）。仅当存在 major 问题时 pass=false。`,
    user: `{{INPUT}}`,
    notes: '程序化清单之外的模型评审（可关闭）',
  },
  relate: {
    name: '关系图谱 · 标签', tier: 'low',
    system: `{{ROLE}}

## 任务
为下面的论文生成知识图谱所需的元数据，只输出一个 JSON 对象：
{"tags":["标签≤8个，中英混合，具体"],"field":"cs|math|physics|bio|medicine|social|engineering|other","subfield":"细分方向","keywords":["关键词≤6"],"lab":"若出自 OpenAI/Anthropic/Google DeepMind 等实验室则填名称，否则 null","importance":1-5整数(基于贡献与影响力),"one_line":"一句话总结(≤80字)","methods":["方法/系统名"],"related_titles":["库内相关论文标题(从候选列表中挑选，≤5)"]}
仅依据给定材料判断，不要臆测。`,
    user: `论文：《{{TITLE}}》
摘要/核心卡片：
{{INPUT}}

库内候选（标题 + 一句话）：
{{CANDIDATES}}`,
    notes: '变量 {{INPUT}} {{CANDIDATES}}',
  },
  judge: {
    name: '追踪器评审', tier: 'low',
    system: `你是学术情报分析员。判断下面的论文元数据：
(1) 是否为指定实验室的正式产出（作者机构署名为该实验室；仅"使用 Claude/GPT/Gemini 等工具"或致谢不计）；
(2) 所属领域与"突破等级"：0=常规论文 1=有意义进展 2=重大进展 3=领域里程碑/长期悬而未决问题的解决。
只输出 JSON：{"is_lab_paper":true/false,"lab":"openai|anthropic|google|null","confidence":0-1,"field":"cs|math|physics|other","subfield":"","breakthrough_level":0-3,"is_solved":是否解决公开难题,"is_major_progress":true/false,"summary_zh":"≤120字中文摘要","reason":"判定理由"}`,
    user: `{{INPUT}}`,
    notes: '追踪器 needs_review 条目的评审',
  },
  generic: {
    name: '通用技能步骤', tier: 'high',
    system: `{{ROLE}}

## 技能步骤说明
{{SPEC}}

## 输出格式
只输出一个 JSON 对象：{"markdown":"本步骤产出(Markdown)","notes":"补充说明"}`,
    user: `论文：《{{TITLE}}》

{{INPUT}}`,
    notes: '导入的第三方技能按标题自动拆解后的通用节点',
  },
};

// ---------- 工作流构建 ----------
export function buildWorkflow(skillBody) {
  const blocks = parseBlocks(skillBody);
  const list = blocks.length === 11 ? blocks : Object.keys(SCHEMAS).map(n => ({ n: +n, title: ['文献基本资料', '主要研究内容', '研究方法', '样本量', '研究时间', '图表解析', '主要结论', '创新点', '局限性', '研究可复刻性', '核心要点总结'][n - 1], en: '', pages: '1 页', template: '', tips: [], personal: n >= 10, raw: '' }));
  const node = (o) => ({ tier: null, deps: [], ...o });
  const nodes = [
    node({ key: 'ingest', title: '解析文档', phase: 'P1 读取', handler: 'ingest', desc: 'PDF / TeX → L0 锚定原文层' }),
    node({ key: 'structure', title: '结构识别 · 类型初判', phase: 'P1 读取', handler: 'structure', deps: ['ingest'], desc: '章节切分、摘要抽取、IMRAD 判断' }),
    node({ key: 'assets', title: '图表清单', phase: 'P1 读取', handler: 'assets', deps: ['structure'], desc: 'Figure/Table 图注与引用段落' }),
    node({ key: 'map', title: '分节精读 (Map)', phase: 'P2 精读', handler: 'map', tier: 'low', deps: ['structure'], desc: '长论文按分片生成 L1 摘要；短文直通' }),
  ];
  list.forEach(b => {
    const nn = String(b.n).padStart(2, '0');
    nodes.push(node({ key: `block${nn}`, title: `板块 ${b.n} · ${b.title}`, phase: 'P2 精读', handler: 'block', tier: 'high', spec: { n: b.n, title: b.title, en: b.en, pages: b.pages, template: b.template, tips: b.tips, personal: b.personal }, deps: b.n <= 9 ? ['map', 'assets'] : ['map', 'assets', ...list.slice(0, 9).map(x => `block${String(x.n).padStart(2, '0')}`)], desc: b.personal ? '结合用户研究背景的个性化分析' : `PPT ${b.pages}` }));
  });
  nodes.push(node({ key: 'qa', title: '质量检查', phase: 'P3 输出', handler: 'qa', tier: 'low', deps: list.map(b => `block${String(b.n).padStart(2, '0')}`), desc: '技能 §3.3 清单 + 模型评审 + 定点重生成' }));
  nodes.push(node({ key: 'relate', title: '关系图谱 · 标签', phase: 'P3 输出', handler: 'relate', tier: 'low', deps: ['qa'], desc: '标签、领域、关联论文、引用边' }));
  nodes.push(node({ key: 'export', title: '归档导出', phase: 'P3 输出', handler: 'export', deps: ['relate'], desc: 'Markdown(--- 分页) / JSON / HTML / DOCX / PPTX' }));
  return { version: '1.1.0', source: 'skill', blocks: list.length, nodes };
}

export function genericWorkflow(skill) {
  const re = /^(#{2,3})\s+(.+)$/gm;
  const heads = [...skill.body.matchAll(re)].filter(m => !/^(概述|工作流程|Phase 1)/.test(m[2]));
  const nodes = [
    { key: 'ingest', title: '解析文档', phase: 'P1 读取', handler: 'ingest', tier: null, deps: [], desc: 'PDF / TeX → L0' },
    { key: 'structure', title: '结构识别', phase: 'P1 读取', handler: 'structure', tier: null, deps: ['ingest'], desc: '章节切分' },
  ];
  heads.forEach((m, i) => {
    const start = m.index; const end = i + 1 < heads.length ? heads[i + 1].index : skill.body.length;
    const section = skill.body.slice(start, end);
    nodes.push({ key: `step${String(i + 1).padStart(2, '0')}`, title: m[2].trim().slice(0, 40), phase: `P2 技能步骤`, handler: 'generic', tier: 'high', deps: [i === 0 ? 'structure' : `step${String(i).padStart(2, '0')}`], spec: { instruction: section.trim() }, desc: '来自导入技能' });
  });
  nodes.push({ key: 'export', title: '归档导出', phase: 'P3 输出', handler: 'export', tier: null, deps: [nodes[nodes.length - 1].key], desc: 'Markdown / JSON / HTML' });
  return { version: skill.version || '1.0.0', source: 'generic', nodes };
}

export function workflowFor(skill) { return skill.id === SKILL_ID ? buildWorkflow(skill.body) : genericWorkflow(skill); }

// ---------- 种子 ----------
export function seed() {
  if (!q1('SELECT 1 FROM collections LIMIT 1')) {
    const t = now();
    run('INSERT INTO collections(id,name,kind,color,icon,description,created_at) VALUES(?,?,?,?,?,?,?)', 'inbox', '收件箱', 'manual', '#6366f1', '📥', '手动导入论文的默认分类', t);
    run('INSERT INTO collections(id,name,kind,color,icon,description,created_at) VALUES(?,?,?,?,?,?,?)', 'tracker-ai', 'AI 学术追踪', 'tracker', '#f59e0b', '📡', 'OpenAI / Anthropic / Google DeepMind 动态与重大进展（自动维护）', t);
  }
  if (!q1('SELECT 1 FROM skills WHERE id=?', SKILL_ID)) {
    const p = path.join(ROOT, 'server', 'assets', 'literature-deep-reading.SKILL.md');
    let body = '';
    try { body = fs.readFileSync(p, 'utf8'); } catch {}
    const md = body.indexOf('# 学术文献精读');
    if (md > 0) body = body.slice(md);
    const skill = { id: SKILL_ID, name: 'SCI文献结构化精读', slug: 'shekang', version: '1.1.0', description: '按 11 个板块生成结构化 PPT 大纲；板块 10-11 结合用户研究背景。', source: 'workbuddy-skill', body };
    run('INSERT INTO skills(id,name,slug,version,description,source,body,workflow,enabled,is_default,updated_at) VALUES(?,?,?,?,?,?,?,?,1,1,?)', skill.id, skill.name, skill.slug, skill.version, skill.description, skill.source, body, S(buildWorkflow(body)), now());  }
  const t = now();
  for (const [key, p] of Object.entries(PROMPTS)) {
    run('INSERT OR IGNORE INTO prompts(key,name,version,tier,system,user,notes,builtin,updated_at) VALUES(?,?,?,?,?,?,?,?,?)', key, p.name, '1.0.0', p.tier, p.system, p.user, p.notes, 1, t);
  }
  const defaults = {
    'profile.research': '（用户尚未填写研究背景。请做通用分析，并在"与我的研究关联"中说明：填写研究背景后可获得个性化分析。）',
    'profile.name': '',
    'agent.budgetTokens': 60000,
    'agent.maxWaitingRuns': 3,
    'pipeline.shortCircuitTokens': 28000,
    'pipeline.qaCritic': true,
    'pipeline.maxFiguresPerCall': 4,
    'tracker.labs': [
      { id: 'openai', name: 'OpenAI', ror: ['05wx9n238'], oaInst: ['I4210161460'], aliases: ['OpenAI'], github: ['openai'], color: '#10a37f', since: '2015-12-01' },
      { id: 'anthropic', name: 'Anthropic', ror: ['056y0v115'], oaInst: ['I4387930290'], aliases: ['Anthropic', 'Anthropic PBC'], github: ['anthropics'], color: '#d97757', since: '2021-01-01' },
      { id: 'google', name: 'Google DeepMind', ror: ['00971b260'], oaInst: ['I4210090411'], aliases: ['Google DeepMind', 'DeepMind', 'Google Research', 'Google Brain'], github: ['google-deepmind'], color: '#4285f4', since: '2012-01-01' },
    ],
    'tracker.fields': [{ id: '17', name: '计算机科学', key: 'cs' }, { id: '26', name: '数学', key: 'math' }, { id: '31', name: '物理学', key: 'physics' }],
    'tracker.fieldFilter': true,
    'tracker.openalexKey': '',
    'tracker.mailto': '',
    // autoDeepRead 默认关闭（台账 F-22）：与界面「已取消自动深读入队 / 默认关闭」文案一致；需要时可在调度设置里手动开启
    'tracker.schedule': { enabled: true, time: '09:00', lookbackDays: 21, autoDeepRead: false, deepReadConcurrency: 2, verifyBudget: 40, progressFeed: true, progressCap: 40, github: true },
    'tracker.userResearchFields': ['cs', 'math', 'physics'],
  };
  for (const [k, v] of Object.entries(defaults)) run('INSERT OR IGNORE INTO settings(key,value) VALUES(?,?)', k, S(v));
}

export function getPrompt(key) { const p = q1('SELECT * FROM prompts WHERE key=?', key); return p ? { ...p } : { system: PROMPTS[key].system, user: PROMPTS[key].user }; }
// {{INPUT}} 是上下文编译器的注入点，vars 未提供时必须原样保留（否则模型模式下输入材料永远进不了请求）
export const fill = (tpl, vars) => String(tpl || '').replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] ?? (k === 'INPUT' ? '{{INPUT}}' : '')) + '');
