// 迷你节点条：18 个方块按状态着色，用于仪表盘/列表中快速感知运行进度
import React from 'react';
import { Chip, TierChip } from '../../ui.jsx';
import { STATUS } from '../../api.js';

const sigCache = new WeakMap();
const sig = (nodes) => {
  if (!nodes) return '';
  let s = sigCache.get(nodes);
  if (s == null) { s = nodes.map(n => `${n.key}:${n.status}:${n.model || ''}`).join('|'); sigCache.set(nodes, s); }
  return s;
};
// memo（自定义比较）：父级每轮轮询都有新数组，但状态未变时跳过 18 个 span 的重渲染（列表 200 行 × 18 = 3600 节点）
export const MiniFlow = React.memo(function MiniFlow({ nodes = [], onSelect, active }) {
  return <div className="row" style={{ gap: 4 }}>
    {nodes.map(n => <span key={n.key} title={`${n.key} ${n.title} · ${STATUS[n.status]?.[0] || n.status}${n.model ? ' · ' + n.model : ''}`} onClick={() => onSelect?.(n.key)}
      className={`dot ${n.status === 'done' ? 'done' : n.status === 'running' ? 'run' : n.status === 'waiting_agent' ? 'agent' : n.status === 'failed' ? 'fail' : 'idle'}`}
      style={{ width: 12, height: 12, opacity: n.key === active ? 1 : .9, outline: n.key === active ? '2px solid var(--accent)' : 'none', outlineOffset: 1, cursor: onSelect ? 'pointer' : 'default', borderRadius: 3 }} />)}
  </div>;
}, (a, b) => a.active === b.active && !!a.onSelect === !!b.onSelect && sig(a.nodes) === sig(b.nodes));
export const MiniFlowDetailed = React.memo(function MiniFlowDetailed({ nodes = [] }) {
  return <div className="row" style={{ gap: 6 }}>{nodes.map(n => <div key={n.key} className="small" style={{ textAlign: 'center' }}><div className={`dot ${n.status === 'done' ? 'done' : n.status === 'running' ? 'run' : n.status === 'waiting_agent' ? 'agent' : n.status === 'failed' ? 'fail' : 'idle'}`} style={{ display: 'block', margin: '0 auto 3px' }} /><span className="mono muted" style={{ fontSize: 10 }}>{n.key.replace('block', 'B')}</span></div>)}</div>;
});
export { Chip, TierChip };
