// 字段长度约束：把「100字以内」这类写在提示词里的软要求变成可校验的硬上限。
// 设计取舍（依据 data/paperflow.sqlite 里 53 条已完成 block11/relate 的实测分布）：
//   block11.quick  中位数 104 字，55% 超过 100，最大 185 —— 若把硬上限卡在 100，会拒掉过半的模型输出；
//   但 100→120 之间几乎都是「多补了一句方法细节」，看不出质量差异，真正的膨胀出现在 120 以上。
// 因此每个字段给两个数：target（文档承诺、写作目标）与 max（硬上限，超了拒收）。
//   落在 (target, max] 的只记 warning，不拒收；超过 max 一律拒收，错误信息带精确差额，便于执行方一次改对。
// 纯函数、无 IO，可独立单测（见 scripts/test-limits.mjs）。

export const LIMITS = {
  // 板块 11：quick 是列表行 + 论文页「核心卡片·速览」的显示预算；120 字约等于两行。
  block11: { quick: { target: 100, max: 120 } },
  // relate：one_line 是图谱/推荐/导出表的一行标签。文档规格已由 60 改为 80（原 60 被 25% 的历史记录违反，
  // 且流水线本就用 quick 顶替它，卡 60 与回退逻辑自相矛盾）。硬上限按与 quick 相同的 1.2 倍留头寸取 96。
  relate: { one_line: { target: 80, max: 96 } },
};

const pickLimits = (schema) => (schema && typeof schema.limits === 'object' ? schema.limits : null);

const countOf = (v) => {
  if (typeof v === 'string') return v.length;
  if (Array.isArray(v)) return v.length;
  return -1;
};

/**
 * @returns {{ok: boolean, error?: string, warnings?: string[]}}
 */
export function checkLimits(data, schema) {
  const limits = pickLimits(schema);
  if (!limits || !data || typeof data !== 'object') return { ok: true, warnings: [] };
  const warnings = [];
  for (const [field, spec] of Object.entries(limits)) {
    const raw = data[field];
    if (raw == null || raw === '') continue;
    const n = countOf(raw);
    if (n < 0) continue;
    const max = typeof spec === 'number' ? spec : spec.max;
    const target = typeof spec === 'number' ? spec : spec.target;
    if (max != null && n > max) {
      return { ok: false, error: `字段 ${field} 超长 ${n - max} 字（${n}/${max}）`, warnings };
    }
    if (target != null && n > target) warnings.push(`${field} 超出建议长度 ${n - target} 字（${n}/${target}），已收下但建议压缩`);
  }
  return { ok: true, warnings };
}
