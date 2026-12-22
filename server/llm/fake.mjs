// 假模型：不联网、不计额度，用于离线验证 18 节点链路与「模型漏字段」这类异常路径。
// 由 settings 的 llm.fake 控制（每次调用现读，改设置即生效，无需重启）：
//   false / 未设置   → 关闭
//   true / 'ok'      → 正常假输出（形状贴合各节点 schema）
//   'missing-markdown' → 板块节点故意省略 markdown，用于验证 F-04 的守卫与重试
//
// 设计原则：纯函数、不 import db（便于单测）；字段值必须让下游消费端不崩，
// 因此除节点专属形状外，还会按 schema 描述兜底填齐其余字段。
const defaultFor = (desc) => {
  const d = String(desc || '');
  if (/布尔/.test(d)) return true;
  if (/整数|1-5|0-3|0-100/.test(d)) return 3;
  // 数组描述：既可能是旧格式 "[...]"，也可能是 "string[]：..." / "x: 数组"
  if (/^\s*\[/.test(d) || /(?:string|number|object|boolean|any)\s*\[\]/i.test(d) || /\[\]\s*[:：]/.test(d) || /数组/.test(d)) return [];
  if (/null/.test(d)) return null;
  if (/页码/.test(d)) return 1;
  return '（假数据）';
};

export function fakeResult({ nodeKey = '', schema = null, mode = 'ok' } = {}) {
  const miss = mode === 'missing-markdown';
  const n = String(nodeKey);
  let out;

  if (n === 'map') {
    out = { section: '假数据节', purpose: '验证分片链路', key_points: ['要点一', '要点二'], evidence: [{ quote: '假引用', page: 1 }], numbers: [], figures: [], limitations: [], terms: [] };
  } else if (/^block\d{2}$/.test(n)) {
    const i = +n.slice(5);
    out = { markdown: `# 板块 ${i}（假数据）\n\n## 说明\n- 由 llm.fake 生成，未调用任何模型\n- 用途：验证下游消费与导出不依赖真实内容\n`, missing: [] };
    if (i === 1) { out.research_type = '研究论文'; out.type_reason = '假数据'; out.title_zh = '假标题'; }
    if (i === 6) { out.figures = []; out.covered = 0; }
    if (i === 8) out.rating = 3;
    if (i === 10) { out.quotes = []; out.dimensions = []; out.overall = '有条件可复刻'; out.relation = '假关联'; }
    if (i === 11) { out.quick = '假数据速览'; out.tips = ['一', '二', '三']; out.insights = ['启示一']; }
    if (miss) delete out.markdown;
  } else if (n === 'qa') {
    out = { pass: true, score: 88, issues: [] };
  } else if (n === 'relate') {
    out = { tags: ['fake', '链路验证'], field: 'cs', subfield: '测试', keywords: ['fake'], methods: ['fake'], one_line: '假模型输出，仅用于验证链路', importance: 3, related_titles: [], lab: null };
  } else if (n.startsWith('judge:')) {
    out = { is_lab_paper: true, lab: 'openai', confidence: 0.9, field: 'math', subfield: '测试', breakthrough_level: 2, is_solved: false, is_major_progress: true, summary_zh: '假数据', reason: '假数据' };
  } else if (n === 'digest') {
    out = { one_line: '假模型速读：验证每日速读链路', points: ['要点一：假数据', '要点二：假数据', '要点三：假数据'], why: '假数据，仅用于验证速读链路', caveats: '仅测试', tags: ['fake', 'digest'] };
  } else if (n.startsWith('event:')) {
    out = { verification: 'unverified', channel: 'personal', notes: '假数据', sources: [] };
  } else {
    out = { markdown: `# ${n || 'step'}（假数据）\n\n- 由 llm.fake 生成\n` };
  }

  // 兜底填齐 schema 其余字段，避免消费端读到 undefined
  for (const [k, desc] of Object.entries(schema?.fields || {})) {
    if (k in out) continue;
    if (miss && k === 'markdown') continue;
    out[k] = defaultFor(desc);
  }
  return out;
}

export const fakeModeOf = (v) => (v === 'missing-markdown' ? 'missing-markdown' : (v ? 'ok' : null));
