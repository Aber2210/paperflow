// 运行详情：React Flow 工作流画布（3 阶段 × 18 节点）+ SSE 实时 + 节点账本/产出 + Agent 接管面板 + 事件日志
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ReactFlow, Background, Controls, MiniMap, Handle, Position, MarkerType } from '@xyflow/react';
import '@xyflow/react/dist/style.css';   // 样式随 React Flow 一起懒加载，首屏不再引入（R8-P1-09）
import { usePoll, useSSE, get, post, fmt, dl, copy, downloadText, TIERS } from '../api.js';
import { nav, navBack, useApp } from '../app.jsx';
import { Card, Chip, TierChip, Btn, Prog, Markdown, Tabs, Empty, Err, KV } from '../ui.jsx';

const ACTIVE = ['queued', 'running', 'waiting_agent'];

const WfNode = React.memo(function WfNode({ data, selected }) {
  const n = data.n; const active = ['running', 'waiting_agent'].includes(n.status);
  const cls = ['wf-node', selected && 'sel', n.status].filter(Boolean).join(' ');
  const prog = n.progress && typeof n.progress.total === 'number' ? n.progress.done / n.progress.total : null;
  return <div className={cls}>
    {data.first && <div className="phase">{n.phase || ''}</div>}
    <Handle type="target" position={Position.Left} style={{ opacity: 0 }} />
    <div className="wf-h"><Chip status={n.status} /><span className="wf-k">{n.key}</span>{n.tier && <TierChip tier={n.tier} />}</div>
    <div className="wf-t">{n.title}</div>
    {active && prog != null && <div className="mt"><Prog value={prog} tone="ok" /></div>}
    <div className="wf-m">{n.model && <span className="wf-x" title={n.model}>{n.model}</span>}{(n.tokens_in || n.tokens_out) ? <span>{fmt.k(n.tokens_in)}→{fmt.k(n.tokens_out)}</span> : null}</div>
    {n.error && <div className="small" style={{ color: 'var(--err)' }}>⚠ {n.error.slice(0, 60)}</div>}
    <Handle type="source" position={Position.Right} style={{ opacity: 0 }} />
  </div>;
});
const nodeTypes = { wf: WfNode };

function buildGraph(nodes) {
  // 阶段按首次出现顺序分列（phase 为 "P1 读取" 之类的字符串）
  const phaseOrder = []; for (const n of nodes) if (!phaseOrder.includes(n.phase)) phaseOrder.push(n.phase);
  const byPhase = {}; for (const n of nodes) (byPhase[n.phase] ||= []).push(n);
  const pos = {}; const out = [];
  for (const p of phaseOrder) (byPhase[p] || []).forEach((n, i) => { pos[n.key] = { x: phaseOrder.indexOf(p) * 290, y: 50 + i * 96 }; out.push({ id: n.key, type: 'wf', position: pos[n.key], data: { n, first: i === 0, pi: phaseOrder.indexOf(p) }, draggable: false, selectable: true }); });
  const st = Object.fromEntries(nodes.map(n => [n.key, n.status]));
  const edges = []; const seen = new Set();
  const add = (s, t) => { if (!st[s] || s === t || seen.has(s + '>' + t)) return; seen.add(s + '>' + t); const cls = st[s] === 'done' && ['running', 'waiting_agent'].includes(st[t]) ? 'active' : st[s] === 'done' && st[t] === 'done' ? 'done' : ''; edges.push({ id: s + '>' + t, source: s, target: t, type: 'smoothstep', className: cls, markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14, color: 'var(--tx3)' }, style: { strokeWidth: 1.6 } }); };
  for (const n of nodes) for (const d of n.deps || []) add(d, n.key);
  for (const p of phaseOrder) { const list = byPhase[p] || []; list.forEach((n, i) => { if (!(n.deps || []).length && i > 0) add(list[i - 1].key, n.key); }); }
  for (let k = 0; k < phaseOrder.length - 1; k++) { const last = (byPhase[phaseOrder[k]] || []).slice(-1)[0]; const first = (byPhase[phaseOrder[k + 1]] || [])[0]; if (last && first) add(last.key, first.key); }
  return { nodes: out, edges };
}

export default function Workflow({ id }) {
  const { toast, refreshBoot } = useApp();
  const run = usePoll('/api/runs/' + id, 4000);
  const [sel, setSel] = useState(null); const [logs, setLogs] = useState([]); const [stream, setStream] = useState(''); const [tab, setTab] = useState('log');
  const r = run.data;
  // 刷新节流（250ms 合并一次）：节点/运行事件风暴时不再每个事件都重拉运行详情
  const lastRefreshRef = useRef(0); const refreshTimerRef = useRef(0);
  const refreshSoon = () => {
    const wait = Math.max(0, 250 - (Date.now() - lastRefreshRef.current));
    if (wait === 0) { lastRefreshRef.current = Date.now(); run.refresh(); }
    else if (!refreshTimerRef.current) refreshTimerRef.current = setTimeout(() => { refreshTimerRef.current = 0; lastRefreshRef.current = Date.now(); run.refresh(); }, wait);
  };
  // 流式 delta 缓冲 80ms 批量写入，避免每个 token 片段触发整页（含 React Flow 画布）重渲染
  const streamBufRef = useRef(''); const streamTimerRef = useRef(0);
  const flushStream = () => {
    streamTimerRef.current = 0;
    if (!streamBufRef.current) return;
    const add = streamBufRef.current; streamBufRef.current = '';
    setStream(s => (s + add).slice(-4000));
  };
  // SSE：节点/运行事件 → 节流刷新；delta → 流式输出；log → 追加
  const hs = {
    node: () => refreshSoon(), run: () => { refreshSoon(); refreshBoot(); }, error: () => refreshSoon(), agent_done: () => refreshSoon(),
    log: (d) => setLogs(l => [...l.slice(-400), { ts: new Date().toISOString(), type: 'log', data: d }]),
    delta: (d) => {
      setTab('stream');
      streamBufRef.current = (streamBufRef.current + (d?.text || '')).slice(-4000);
      if (!streamTimerRef.current) streamTimerRef.current = setTimeout(flushStream, 80);
    },
  };
  useSSE('/api/runs/' + id + '/events', hs, [id]);
  useEffect(() => () => { clearTimeout(refreshTimerRef.current); refreshTimerRef.current = 0; clearTimeout(streamTimerRef.current); streamTimerRef.current = 0; }, [id]);
  useEffect(() => { if (r && sel == null) setSel(r.current || r.nodes.find(n => n.status !== 'done')?.key || 'ingest'); }, [r && r.current, sel]);
  useEffect(() => { setLogs([]); setStream(''); setSel(null); streamBufRef.current = ''; }, [id]);
  const graph = useMemo(() => buildGraph(r?.nodes || []), [r?.nodes]);
  const nodes = useMemo(() => graph.nodes.map(nd => ({ ...nd, selected: nd.id === sel })), [graph, sel]);
  const node = r?.nodes.find(n => n.key === sel);
  const full = r?.nodes?.find(n => n.key === sel);
  const act = r && ACTIVE.includes(r.status);
  const doAct = async (fn, ok) => { try { await fn(); run.refresh(); refreshBoot(); toast(ok); } catch (e) { toast(e.message, 'err'); } };
  if (!r) return <div className="muted">加载中…</div>;
  const events = r.events || []; const allLogs = [...events.filter(e => ['log', 'agent', 'agent_done', 'error'].includes(e.type)), ...logs.filter(l => !events.some(e => e.data?.msg && e.data.msg === l.data.msg))];
  const curNode = r.nodes.find(n => n.key === r.current);
  return <>
    <div className="page-h">
      <div><h1 style={{ cursor: 'pointer' }} onClick={() => nav('/library/' + r.paper_id)}>{r.paper?.title}</h1>
        <p className="row"><Chip status={r.status} /><span>{r.kind === 'tracker' ? '追踪器触发' : '手动触发'} · {r.id}</span>{r.config?.skill && <span>技能 {r.config.skill.name} v{r.config.skill.version}</span>}{r.config?.mode && <span>启动时模式 {r.config.mode}</span>}</p></div>
      <div className="actions">
        <Btn onClick={() => navBack('/pipeline')} title="回到进入画布前的页面（直接打开时回流水线）">← 返回</Btn>
        {act && <Btn onClick={() => doAct(() => post(`/api/runs/${id}/cancel`), '已请求取消')}>取消</Btn>}
        {['failed', 'cancelled', 'waiting_agent'].includes(r.status) && <Btn primary onClick={() => doAct(() => post(`/api/runs/${id}/retry`), '已重新排队')}>重试运行</Btn>}
        {(r.status === 'waiting_agent' || r.status === 'failed') && curNode && <Btn onClick={() => doAct(() => post(`/api/runs/${id}/skip`, { node: curNode.key }), `已跳过 ${curNode.key}`)}>跳过 {curNode.key}</Btn>}
        {r.status === 'done' && ['md', 'pptx', 'docx', 'html'].map(f => <Btn key={f} onClick={() => dl(`/api/runs/${id}/export?format=${f}`)}>导出 {f.toUpperCase()}</Btn>)}
        <Btn ghost onClick={() => nav('/library/' + r.paper_id)}>论文页</Btn>
      </div>
    </div>
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) 420px', alignItems: 'start' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row between small muted" style={{ padding: '0 4px' }}>
          <span>进度 <b style={{ color: 'var(--tx)' }}>{Math.round(r.progress * 100)}%</b> · 完成 {r.nodes.filter(n => ['done', 'skipped'].includes(n.status)).length}/{r.nodes.length} · 当前 {r.current || '—'}</span>
          <span>用量 入 {fmt.k(r.stats?.in)} / 出 {fmt.k(r.stats?.out)} · Agent 节点 {r.stats?.agent || 0}/{r.stats?.calls || 0}</span>
        </div>
        <div className="card" style={{ height: 'calc(100vh - 250px)', minHeight: 560, overflow: 'hidden' }}>
          <ReactFlow nodes={nodes} edges={graph.edges} nodeTypes={nodeTypes} fitView fitViewOptions={{ padding: .12, maxZoom: 1 }} minZoom={.2} onNodeClick={(_, nd) => setSel(nd.id)} nodesConnectable={false} elementsSelectable proOptions={{ hideAttribution: true }}>
            <Background gap={22} size={1} color="var(--line)" /><Controls showInteractive={false} style={{ bottom: 'auto', top: 10, left: 10 }} /><MiniMap pannable zoomable style={{ width: 150, height: 96, background: 'var(--card)', border: '1px solid var(--line)' }} maskColor="rgba(128,128,128,0.18)" nodeColor={nd => ({ done: 'var(--ok)', running: 'var(--info)', waiting_agent: '#a855f7', failed: 'var(--err)' })[nd.data.n.status] || 'var(--line)'} />
          </ReactFlow>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {node && <NodeDetail n={node} full={full} run={r} onRefresh={run.refresh} toast={toast} />}
        <Card pad={false}>
          <div style={{ padding: '10px 14px 0' }}><Tabs value={tab} onChange={setTab} tabs={[['log', '事件日志', allLogs.length], ['stream', '实时输出流', stream ? 1 : 0]]} /></div>
          <div style={{ padding: '0 14px 14px' }}>
            {tab === 'stream' ? <pre className="stream">{stream || '（模型流式输出将在此显示；Agent 模式无流式输出）'}</pre> : <div className="log">{allLogs.length ? allLogs.map((e, i) => <div key={i} className="log-i"><span className="log-t">{fmt.date(e.ts).slice(-5)}</span><span className={e.type === 'error' ? 'log-error' : e.type.startsWith('agent') ? 'log-agent' : ''}>{e.type === 'agent' ? '🤖 等待 Agent：' : e.type === 'agent_done' ? '✅ Agent 已提交：' : e.type === 'error' ? '⚠ ' : ''}{e.data.msg || e.data.label || JSON.stringify(e.data).slice(0, 100)}</span></div>) : <div className="muted small">暂无事件</div>}</div>}
          </div>
        </Card>
      </div>
    </div>
  </>;
}

function NodeDetail({ n, full, run, onRefresh, toast }) {
  const out = full?.output;   const input = full?.input; const ledgers = input?.ledgers || [];
  const dur = n.started_at && n.finished_at ? fmt.ms(new Date(n.finished_at) - new Date(n.started_at)) : null;
  const via = input?.via || (n.model === 'agent' ? 'agent' : n.model ? 'model' : null);
  const taskId = n.progress?.agentTask;
  const renderOut = () => {
    if (!out) return <Empty icon="⏳">尚未产出</Empty>;
    if (n.key === 'ingest') return <KV items={[['来源', { tex: 'LaTeX 源码', pdf: 'PDF 全文', meta: '仅元数据' }[out.source]], ['页数', out.pages], ['章节', out.sections], ['图表', out.figures], ['tokens', fmt.n(out.tokens)], ['解析备注', (out.notes || []).join('；')]]} />;
    if (n.key === 'structure') return <><KV items={[['类型初判', out.typeGuess], ['含参考文献', out.hasReferences ? '是' : '否'], ['全文可用', out.fullText ? '是' : '否'], ['摘要长度', out.abstract?.length]]} /><div className="small muted mt">识别章节</div><div className="row" style={{ marginTop: 4 }}>{out.sections.map(s => <span key={s.id} className="pill" title={`${s.chars} 字符 · p.${s.page || '?'}`}>{s.kind === 'front' ? '首页' : s.title}</span>)}</div></>;
    if (n.key === 'assets') return <div className="tbl-wrap"><table className="tbl">{out.figures.map(f => <tr key={f.id}><td className="mono">{f.id}</td><td>{f.caption}</td><td className="muted">p.{f.page || '?'}</td></tr>)}</table></div>;
    if (n.key === 'map') return out.mode === 'short-circuit' ? <div className="err" style={{ background: 'var(--ok-bg)', color: 'var(--ok)' }}>直通模式：全文 ≤ 阈值，零信息损失</div> : out.digests.map(d => <div key={d.id} className="small" style={{ marginBottom: 6 }}><b>{d.title} (p.{d.page || '?'})</b> · {d.model}<div className="muted">{JSON.stringify(d.data).slice(0, 220)}</div></div>);
    if (n.key === 'qa') return <><div className="row">{out.checks.map(c => <div key={c.name} className={`check ${c.pass ? 'ok' : 'bad'}`} title={c.detail}><b>{c.name}</b><span className="muted">{c.detail.slice(0, 60)}</span></div>)}</div><div className="row mt"><Chip status={out.passed ? 'done' : 'failed'} label={out.passed ? '通过' : '待改进'} /><b>得分 {out.score}</b>{out.regenerated?.length > 0 && <span className="muted">重生成 {out.regenerated.join(',')}</span>}</div>{out.critic?.issues?.length ? <div className="mt small">{out.critic.issues.map((i, k) => <div key={k}>• [{i.severity}] {i.block}: {i.detail}</div>)}</div> : null}</>;
    if (n.key === 'relate') return <><KV items={[['领域', out.field], ['细分', out.subfield], ['重要性', out.importance], ['一句话', out.one_line], ['方法', (out.methods || []).join('、')]]} /><div className="row mt">{out.tags.map(t => <span key={t} className="pill">{t}</span>)}</div>{out.edges?.length > 0 && <div className="small muted mt">边：{out.edges.map(e => `${e.kind}→${e.b.slice(-6)}`).join(' · ')}</div>}</>;
    if (n.key === 'export') return <KV items={[['页数', out.slides], ['字符', fmt.n(out.chars)], ['格式', (out.formats || []).join(' / ')], ['标签', (out.tags || []).join('、')]]} />;
    if (out.markdown) return <Markdown src={out.markdown} />;
    return <pre className="stream" style={{ maxHeight: 320 }}>{JSON.stringify(out, null, 1).slice(0, 6000)}</pre>;
  };
  return <Card title={<span className="row"><span className="mono muted">{n.key}</span>{n.title}</span>} extra={<Chip status={n.status} />} pad={false}>
    <div style={{ padding: '12px 16px', display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="row small muted"><span>档位 {TIERS[n.tier]?.[0] || '—'}</span><span>执行 {via === 'agent' ? 'Agent 接管' : n.model || '—'}</span>{dur && <span>耗时 {dur}</span>}<span>入 {fmt.k(n.tokens_in)} / 出 {fmt.k(n.tokens_out)} tok</span></div>
      {n.progress && n.progress.total != null && <div className="small">进度 {n.progress.done}/{n.progress.total}<div className="mt"><Prog value={n.progress.done / n.progress.total} /></div></div>}
      {n.error && <Err msg={n.error} />}
      {n.status === 'waiting_agent' && taskId && <AgentTaskPanel taskId={taskId} onSubmitted={onRefresh} toast={toast} />}
      {ledgers.length > 0 && ledgers[0].items && <Ledger ledgers={ledgers} via={via} />}
      <div style={{ maxHeight: 520, overflow: 'auto' }}>{renderOut()}</div>
    </div>
  </Card>;
}

function Ledger({ ledgers, via }) {
  return <div><div className="small muted">上下文账本（{via === 'agent' ? 'Agent 预算' : '模型窗口'}）</div>
    {ledgers.map((L, i) => <div key={i} className="mt"><div className="row between small"><span>预算 {fmt.n(L.budget)} tok</span><span>装入 {fmt.n(L.used)} tok · {L.items.length} 项{L.dropped?.length ? ` · 裁掉 ${L.dropped.length} 项` : ''}{L.via ? ` · ${L.via}` : ''}</span></div>
      <div className="prog mt"><div className="prog-bar" style={{ width: `${Math.min(100, L.used / L.budget * 100)}%`, background: L.used / L.budget > .9 ? 'var(--warn)' : 'var(--accent)' }} /></div>
      <table className="tbl ledger" style={{ marginTop: 6 }}>{L.items.map(it => <tr key={it.key} className={it.truncated ? 'cut' : ''}><td style={{ padding: '3px 6px' }}>{it.title}</td><td className="mono right" style={{ padding: '3px 6px' }}>{fmt.n(it.tokens)}{it.truncated ? ` / ${fmt.n(it.of)}` : ''}</td></tr>)}</table>
      {L.dropped?.length > 0 && <div className="small muted mt">预算不足未装入：{L.dropped.join('、')}</div>}
    </div>)}
  </div>;
}

export function AgentTaskPanel({ taskId, onSubmitted, toast, compact }) {
  const [t, setT] = useState(null); const [open, setOpen] = useState(false); const [text, setText] = useState(''); const [busy, setBusy] = useState(false);
  useEffect(() => { get('/api/agent/tasks/' + taskId).then(setT).catch(() => {}); }, [taskId]);
  const { boot, refreshBoot } = useApp();
  const submit = async () => { setBusy(true); try { await post(`/api/agent/tasks/${taskId}/submit`, { result: text, reviewer: 'ui' }); toast('已提交，工作流继续'); setOpen(false); setText(''); onSubmitted?.(); refreshBoot?.(); } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); } };
  const isModel = boot?.router?.manualRoute === 'model';
  const done = t && t.status !== 'pending';
  return <div style={{ background: 'var(--warn-bg)', border: '1px solid var(--warn)', borderRadius: 10, padding: 12 }}>
    <div className="row between"><b>🤖 等待 Agent 接管</b><span className="mono small">{taskId}</span></div>
    <div className="small mt">{t?.title} · 预估 <b>{fmt.n(t?.est_tokens)}</b> tokens 的自包含任务包{done ? <Chip status={t.status} label={t.status} /> : null}</div>
    {!done && <div className="row mt">
      <Btn sm onClick={async () => { const ok = await copy(t?.instruction || ''); toast(ok ? '指令已复制到剪贴板' : '复制失败', ok ? 'ok' : 'err'); }}>复制完整指令</Btn>
      <Btn sm onClick={() => downloadText(taskId + '.md', t?.instruction || '')}>下载 .md</Btn>
      <Btn sm primary onClick={() => setOpen(o => !o)}>{open ? '收起' : '在此提交结果'}</Btn>
      {isModel && <Btn sm onClick={async () => { try { await post('/api/agent/handover', { ids: [taskId] }); toast('已交接给模型重试'); onSubmitted?.(); } catch (e) { toast(e.message, 'err'); } }}>交接给模型</Btn>}
    </div>}
    {!done && open && <div className="mt"><div className="small muted" style={{ marginBottom: 4 }}>按指令的「输出要求」粘贴结果（JSON 或 Markdown）：</div><textarea className="in ta" style={{ minHeight: 160 }} value={text} onChange={e => setText(e.target.value)} placeholder='{"markdown": "...", ...}' /><div className="row mt"><Btn sm primary disabled={busy || !text.trim()} onClick={submit}>{busy ? '提交中…' : '提交结果'}</Btn><span className="small muted">CLI：node scripts/agent-bridge.mjs submit {taskId} result.json</span></div></div>}
    {!open && !done && <details className="mt"><summary className="small muted" style={{ cursor: 'pointer' }}>如何让 WorkBuddy Agent 接手？</summary><div className="small mt">对我说「请接管 PaperFlow 的待处理任务」，或在本机执行：<pre className="stream mt">node scripts/agent-bridge.mjs next{"\n"}node scripts/agent-bridge.mjs submit {taskId} &lt;结果文件&gt;</pre>HTTP：GET /api/agent/next · POST /api/agent/tasks/{taskId}/submit</div></details>}
  </div>;
}
