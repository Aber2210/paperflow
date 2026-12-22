// 流水线总览：把「论文 → 18 节点 DAG → 解读产出」这条主线摊开，AI 进展追踪只是喂进来的论文来源之一。
// 两条队列 lane：直连（手动导入）与普通（追踪器/事件材料等）；每条运行实际走 model 或 agent 通道，运行中可手动切换。
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { usePoll, post, fmt, ORIGINS } from '../api.js';
import { nav, useApp } from '../app.jsx';
import { Card, Chip, Btn, Select, Empty, Spin, Prog } from '../ui.jsx';
import { MiniFlow } from './blocks/MiniFlow.jsx';

// 状态分组：执行中/等待 Agent/排队中/失败默认展开；已完成/已取消是历史归档，默认折叠（点头部展开，状态记 localStorage）。
// 折叠组不渲染表格与 18 节点条 → 200 条运行不再一次性挂 3600 个 DOM 节点。
const GROUPS = [['running', '执行中', true], ['waiting_agent', '等待 Agent', true], ['queued', '排队中', true], ['failed', '失败', true], ['done', '已完成', false], ['cancelled', '已取消', false]];
const ACTIVE = ['queued', 'running', 'waiting_agent'];
const OPEN_KEY = 'pf.pipeline.groups';
const loadOpen = () => {
  const d = Object.fromEntries(GROUPS.map(([k, , v]) => [k, v]));
  try { const s = JSON.parse(localStorage.getItem(OPEN_KEY) || 'null'); if (s && typeof s === 'object') for (const k of Object.keys(d)) if (typeof s[k] === 'boolean') d[k] = s[k]; } catch {}
  return d;
};

const RunRow = React.memo(function RunRow({ r, act }) {
  const o = ORIGINS[r.paper?.origin || 'manual'] || ORIGINS.manual;
  return <tr>
    <td><span className="paper-t" onClick={() => nav('/run/' + r.id)}>{r.paper?.title || r.paper_id}</span><div className="muted small mono">{r.id}{r.forced ? ` · 强制 ${r.forced}` : ''}</div></td>
    <td><Chip status={o.tone} label={o.short} /></td>
    <td><Chip status={r.mode === 'agent' ? 'agent' : 'ok'} label={r.mode === 'agent' ? 'Agent' : '模型'} /></td>
    <td><MiniFlow nodes={r.nodes} active={r.current} /></td>
    <td style={{ minWidth: 120 }}><Prog value={r.progress} tone={r.status === 'failed' ? 'err' : 'ok'} /><span className="small muted">{Math.round(r.progress * 100)}% · {r.current || '—'}</span></td>
    <td className="small muted">{fmt.k(r.stats?.in)}→{fmt.k(r.stats?.out)}</td>
    <td className="small muted">{fmt.ago(r.created_at)}</td>
    <td className="nowrap"><Btn sm onClick={() => nav('/run/' + r.id)}>画布</Btn>{ACTIVE.includes(r.status) && <>{r.mode === 'agent'
      ? <Btn sm className="mt" onClick={() => act(() => post(`/api/runs/${r.id}/route`, { route: 'model' }), '已切换为模型通道')}>切模型</Btn>
      : <Btn sm className="mt" onClick={() => act(() => post(`/api/runs/${r.id}/route`, { route: 'agent' }), '已切换为 Agent 通道')}>切 Agent</Btn>}<Btn sm ghost className="mt" onClick={() => act(() => post(`/api/runs/${r.id}/cancel`), '已请求取消')}>取消</Btn></>}{['failed', 'cancelled', 'waiting_agent'].includes(r.status) && <Btn sm primary className="mt" onClick={() => act(() => post(`/api/runs/${r.id}/retry`), '已重新排队')}>重试</Btn>}</td>
  </tr>;
});

const RunGroup = React.memo(function RunGroup({ k, label, list, total, open, onToggle, act }) {
  return <div className="fold">
    <button type="button" className="fold-h" aria-expanded={open} onClick={() => onToggle(k)}>
      <i className="fold-c">{open ? '▾' : '▸'}</i>
      <span className="fold-t">{label}（本页 {list.length}{total != null ? ` / 全库 ${total}` : ''}）</span>
      <span className="fold-s">{open ? '收起' : '展开查看'}</span>
    </button>
    {open && <div className="fold-b"><Card pad={false}>
      <div className="tbl-wrap"><table className="tbl"><thead><tr><th>论文</th><th>来源</th><th>通道</th><th style={{ minWidth: 260 }}>节点流程</th><th>进度</th><th>用量</th><th>创建</th><th>操作</th></tr></thead><tbody>
        {list.map(r => <RunRow key={r.id} r={r} act={act} />)}
      </tbody></table></div>
    </Card></div>}
  </div>;
});

export default function Pipeline() {
  const { toast, refreshBoot } = useApp();
  // 首屏窗口化（R8-P2-13）：默认只取最近 60 条（~140KB），需要更多时「加载更多」扩到最多 200 条；
  // 接口已改批量轻量摘要（节点只回 key/title/status/model，不含 input/output/log）
  const [limit, setLimit] = useState(60);
  const d = usePoll('/api/runs?limit=' + limit, 10000, [limit]);
  const [f, setF] = useState({ status: '', lane: '', origin: '' });
  const [openMap, setOpenMap] = useState(loadOpen);
  useEffect(() => { try { localStorage.setItem(OPEN_KEY, JSON.stringify(openMap)); } catch {} }, [openMap]);
  const toggle = useCallback((k) => setOpenMap(m => ({ ...m, [k]: !m[k] })), []);
  const runs = useMemo(() => d.data?.items || [], [d.data]);
  // 统计卡与分组标题以全库 totals 为准（本页仅最近 200 条；避免 40 条新运行把 40 条已完成挤出窗口后被误读为「已完成从 199 掉到 159」）
  const totals = d.data?.totals || {}; const lane = d.data?.activeByLane || {};
  const stat = { direct: lane.direct || 0, normal: lane.normal || 0, queued: totals.queued || 0, waiting: totals.waiting_agent || 0, running: totals.running || 0, done: totals.done || 0, failed: totals.failed || 0 };
  const refreshRuns = d.refresh;
  const act = useCallback(async (fn, ok) => { try { await fn(); refreshRuns(); refreshBoot(); toast(ok); } catch (e) { toast(e.message, 'err'); } }, [refreshRuns, refreshBoot, toast]);

  const shown = useMemo(() => runs.filter(r =>
    (!f.status || r.status === f.status) &&
    (!f.lane || r.lane === f.lane) &&
    (!f.origin || (r.paper?.origin || 'manual') === f.origin)), [runs, f]);

  const byStatus = useMemo(() => { const m = {}; for (const r of shown) (m[r.status] ||= []).push(r); return m; }, [shown]);

  return <>
    <div className="page-h">
      <div><h1>流水线</h1><p>每篇论文走一条 18 节点 DAG：读取 → 结构化 → 深度精读 → 质检归档。点任意一行进入可视化画布（画布左上「← 返回」可回到本页）。</p></div>
      <div className="actions"><Btn onClick={() => nav('/library')}>论文库</Btn><Btn primary onClick={() => nav('/library')}>＋ 导入并解读</Btn></div>
    </div>

    <div className="grid g4">
      <Card><div className="stat-v">{stat.direct}</div><div className="stat-l">直连通道在途</div><div className="stat-s">外部 provider 直接执行</div></Card>
      <Card><div className="stat-v">{stat.normal}</div><div className="stat-l">普通通道在途</div><div className="stat-s">其中 {stat.waiting} 个在等 Agent</div></Card>
      <Card><div className="stat-v">{stat.queued}</div><div className="stat-l">排队中</div><div className="stat-s">等待并发槽</div></Card>
      <Card><div className="stat-v">{stat.done}</div><div className="stat-l">已完成</div><div className="stat-s">{stat.failed} 个失败</div></Card>
    </div>

    <div className="err mt" style={{ background: 'var(--info-bg)', color: 'var(--info)' }}>
      <b>解读路由</b>：默认由 Agent 处理（后台自动任务进入待认领队列）；有可用模型时，<b>手动导入的论文与手动激活的运行/流水线队列</b>（精读 / 批量精读 / 精读未读材料 / 手动解读）由外部 provider 执行，无模型或 Agent 会话租约有效时交给 Agent。运行中可在每行「切模型 / 切 Agent」或画布手动切换通道。<br />
      <b>自动精读范围</b>：默认只捞取「AI 攻克开放难题」与「事件台账材料」；三家实验室的普通论文只收录、不主动精读（仅当「自动精读范围」设为全部时才轮到），需要时在论文页或列表里点「手动解读」。
    </div>

    <div className="row mt">
      <Select value={f.status} onChange={e => setF({ ...f, status: e.target.value })}><option value="">全部状态</option>{GROUPS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>
      <Select value={f.lane} onChange={e => setF({ ...f, lane: e.target.value })}><option value="">全部通道</option><option value="direct">直连 · provider 队列</option><option value="normal">普通 · 按路由</option></Select>
      <Select value={f.origin} onChange={e => setF({ ...f, origin: e.target.value })}><option value="">全部来源</option>{Object.entries(ORIGINS).map(([k, o]) => <option key={k} value={k}>{o.label}</option>)}</Select>
      <span className="muted small">共 {shown.length} 条运行（列表仅展示最近 {limit} 条；各状态全库总数见分组标题） · 点击各状态标题可折叠 / 展开</span>
      {limit < 200 && runs.length >= limit && <Btn sm onClick={() => setLimit(l => Math.min(200, l + 60))}>加载更多（{limit}/200）</Btn>}
    </div>

    {d.loading && !d.data ? <div className="mt"><Spin>加载中…</Spin></div> : !shown.length ? <div className="mt"><Empty icon="🧭">没有符合条件的运行</Empty></div> :
      GROUPS.map(([k, label]) => { const list = byStatus[k] || []; if (!list.length && !(totals[k] > 0)) return null; return <RunGroup key={k} k={k} label={label} list={list} total={totals[k] ?? 0} open={!!openMap[k]} onToggle={toggle} act={act} />; })
    }
  </>;
}
