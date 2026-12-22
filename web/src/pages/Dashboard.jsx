// 仪表盘：全局指标、进行中的运行、模型路由、多维分布、追踪器概览、活动流
import React from 'react';
import { usePoll, fmt, FIELDS } from '../api.js';
import { useApp, nav } from '../app.jsx';
import { Card, Stat, Chip, BarRows, StackCols, Donut, Legend, Btn, Empty, Spin } from '../ui.jsx';
import { MiniFlow } from '../pages/blocks/MiniFlow.jsx';

const STATUS_TONE = { done: 'done', running: 'run', waiting_agent: 'agent', queued: 'wait', failed: 'fail', cancelled: 'idle' };

export default function Dashboard() {
  const { refreshBoot } = useApp();
  const stats = usePoll('/api/stats', 12000);
  const s = stats.data;
  // 首屏只先打 stats；其余请求等 stats 到达后再挂载，减少冷启动并发
  const runs = usePoll(s ? '/api/runs?limit=8' : null, 8000); const models = usePoll(s ? '/api/models' : null, 15000); const usage = usePoll(s ? '/api/usage' : null, 15000);
  if (!s) return <>
    <div className="page-h">
      <div><h1>仪表盘</h1><p>论文资产、精读工作流、模型路由与学术追踪的实时状态</p></div>
    </div>
    {stats.error ? <div className="empty">统计加载失败：{stats.error}</div> : <>
      <div className="grid g3">{[0, 1, 2, 3, 4, 5].map(i => <div key={i} className="stat skel"><div className="skel-l" style={{ width: '42%' }} /><div className="skel-l" style={{ width: '66%', height: 14 }} /><div className="skel-l" style={{ width: '54%' }} /></div>)}</div>
      <div className="grid g23 mt"><div className="card skel-card"><Spin>正在加载统计…</Spin></div><div className="card skel-card" /><div className="grid g4 mt skel-row">{[0, 1, 2, 3].map(i => <div key={i} className="card skel-card" />)}</div></div>
    </>}
  </>;
  const P = s.papers; const T = s.tracker; const router = s.router;
  const modelsExist = (router.models?.length || 0) > 0;
  const active = (runs.data?.items || []).filter(r => ['queued', 'running', 'waiting_agent'].includes(r.status));
  const kindColor = { manual: 'var(--accent)', tracker: 'var(--violet)' };
  return <>
    <div className="page-h">
      <div><h1>仪表盘</h1><p>论文资产、精读工作流、模型路由与学术追踪的实时状态</p></div>
      <div className="actions">
        <Btn onClick={() => nav('/library?import=1')} primary>＋ 导入论文</Btn>
        <Btn onClick={() => nav('/tracker')}>追踪器</Btn>
        <Btn ghost onClick={() => { stats.refresh(); runs.refresh(); refreshBoot(); }}>刷新</Btn>
      </div>
    </div>
    <div className="grid g3">
      <Stat label="论文总数" value={fmt.n(P.total)} sub={`手动 ${P.manual} · 追踪 ${P.tracker} · 含 PDF ${P.withPdf}`} tone="accent" onClick={() => nav('/library')} />
      <Stat label="已完成精读" value={fmt.n(P.read)} sub={`覆盖率 ${P.total ? Math.round(100 * P.read / P.total) : 0}%`} tone="ok" onClick={() => nav('/library?status=read')} />
      <Stat label="精读进行中" value={fmt.n(P.reading)} sub={`活动运行 ${runs.data?.active ?? 0}`} tone="info" onClick={() => nav('/library?status=reading')} />
      <Stat label="Agent 待处理任务" value={fmt.n(s.agent.pending)} sub={`已完成 ${s.agent.done} · 等待中运行 ${s.agent.waitingRuns}`} tone={s.agent.pending ? 'warn' : undefined} onClick={() => nav('/settings?tab=agent')} />
      <Stat label="工作流运行" value={fmt.n(s.runs.total)} sub={s.runs.byStatus.map(x => `${x.k} ${x.n}`).join(' · ') || '—'} tone={s.runs.byStatus.some(x => x.k === 'failed') ? 'err' : undefined} onClick={() => nav('/library')} />
      <Stat label={router.mode === 'model' ? 'LLM 调用 / tokens' : '默认路由 · Agent'} value={router.mode === 'model' ? fmt.k(s.llm.calls) : 'Agent'} sub={router.mode === 'model' ? `入 ${fmt.k(s.llm.tokensIn)} · 出 ${fmt.k(s.llm.tokensOut)}${s.llm.cost > 0 ? ` · 费用 $${(+s.llm.cost).toFixed(4)}` : ''}` : (router.manualRoute === 'model' ? `手动导入/手动激活走 provider · 高 ${router.high} / 低 ${router.low} 个模型` : `未配置模型 · 高 ${router.high} / 低 ${router.low}`)} tone={router.mode === 'model' ? 'accent' : 'warn'} onClick={() => nav('/settings?tab=models')} />
    </div>

    <div className="grid g23 mt">
      <Card title="进行中的精读工作流" extra={<span className="muted small">{active.length} 个活动</span>}>
        {active.length === 0 ? <Empty icon="🧘">当前没有进行中的运行</Empty> : <div className="grid" style={{ gap: 10 }}>
          {active.map(r => <div key={r.id} className="paper-row" style={{ padding: '8px 4px' }}>
            <div><div className="paper-t" onClick={() => nav('/run/' + r.id)}>{r.paper?.title}</div>
              <div className="paper-m"><Chip status={r.status} /><span>{r.kind === 'tracker' ? '追踪器触发' : '手动'} · {r.id.slice(-6)}</span><span>进度 {Math.round(r.progress * 100)}%</span></div></div>
            <div style={{ width: 280 }}><MiniFlow nodes={r.nodes} /></div>
          </div>)}
        </div>}
      </Card>
      <Card title="模型路由" extra={<Btn sm ghost onClick={() => nav('/settings?tab=models')}>配置</Btn>}>
        {modelsExist ? <div className="grid" style={{ gap: 10 }}>
          <KVChain title="高档链（板块生成）" list={models.data?.chainHigh} />
          <KVChain title="低档链（映射/评审/关系）" list={models.data?.chainLow} />
          <div className="muted small">已启用 {router.enabledProviders}/{router.providers} 个 Provider · {router.models.length} 个模型（高 {router.high} / 中 {router.medium} / 低 {router.low}）。{router.mode === 'model' ? '当前所有任务走 provider（tracker.agentOnly=false）。' : '默认 Agent 处理后台自动任务；手动导入的论文与手动激活的运行/流水线队列走 provider。'}按模型窗口自动编译上下文，失败沿链降级。</div>
          {usage.data?.byModel?.length > 0 && <BarRows data={usage.data.byModel.map(x => ({ k: x.model, n: x.calls }))} title="调用次数" />}
          {usage.data?.budget && (usage.data.calls?.cost > 0 || usage.data.budget.dailyLimitUsd > 0 || usage.data.budget.monthlyLimitUsd > 0) && <div className="small">
            累计费用 <b>${(+(usage.data.calls?.cost || 0)).toFixed(4)}</b> · 今日 ${(usage.data.budget.dailyCostUsd || 0).toFixed(4)}{usage.data.budget.dailyLimitUsd > 0 ? ` / 上限 $${usage.data.budget.dailyLimitUsd}` : ''} · 本月 ${(usage.data.budget.monthlyCostUsd || 0).toFixed(4)}{usage.data.budget.monthlyLimitUsd > 0 ? ` / 上限 $${usage.data.budget.monthlyLimitUsd}` : ''}
            {usage.data.budget.blocked && <span className="chip sm fail" style={{ marginLeft: 6 }}>预算熔断：{usage.data.budget.reason}</span>}
          </div>}
        </div> : <div className="grid" style={{ gap: 10 }}>
          <div><Chip status="waiting_agent" /></div>
          <div className="small muted">未配置模型：所有 LLM 节点生成自包含任务包，由 Agent 通过 UI / CLI / HTTP 三种桥接之一接管；等待期间释放并发槽。</div>
          <Btn sm onClick={() => nav('/settings?tab=agent')}>打开 Agent 接管面板</Btn>
          <Btn sm ghost onClick={() => nav('/settings?tab=models')}>配置 Provider</Btn>
        </div>}
      </Card>
    </div>

    <div className="grid g4 mt">
      <Card title="来源"><Donut data={s.bySource} colorOf={k => kindColor[k]} /><Legend items={s.bySource.map(x => [x.k === 'tracker' ? '追踪器' : '手动导入', x.n])} colorOf={k => kindColor[k === '追踪器' ? 'tracker' : 'manual']} /></Card>
      <Card title="状态分布"><BarRows data={s.byStatus.map(x => ({ k: ({ new: '未精读', queued: '排队中', reading: '精读中', read: '已精读' })[x.k] || x.k, n: x.n }))} /></Card>
      <Card title="研究领域"><BarRows data={s.byField.map(x => ({ k: FIELDS[x.k] || x.k, n: x.n }))} color="var(--violet)" max={6} /></Card>
      <Card title="实验室 / 来源机构"><BarRows data={s.byLab.map(x => ({ k: x.k, n: x.n }))} color="var(--info)" max={6} /></Card>
    </div>

    <div className="grid g23 mt">
      <Card title="月度入库趋势（手动 vs 追踪）"><StackCols data={s.byMonth} /><Legend items={[['manual', '手动导入'], ['tracker', '追踪器']]} colorOf={k => kindColor[k]} /></Card>
      <Card title="文献类型"><BarRows data={s.byType.map(x => ({ k: x.k, n: x.n }))} color="var(--warn)" /></Card>
    </div>

    <div className="grid g3 mt">
      <Card title="标签云">{s.tags.length ? <div className="row">{s.tags.map(t => <span key={t.t} className="pill" style={{ fontSize: Math.min(15, 11 + t.n * .6) }}>{t.t} <b className="muted">{t.n}</b></span>)}</div> : <Empty>暂无标签</Empty>}</Card>
      <Card title="分类"><BarRows data={s.collections.map(c => ({ k: `${c.icon || '📁'} ${c.name}`, n: c.n }))} /></Card>
      <Card title="评分分布" extra={<span className="muted small">来自板块 8 / 10</span>}>
        <div className="small muted">创新性</div><BarRows data={Object.entries(s.scores.innovation).map(([k, n]) => ({ k, n }))} color="var(--accent)" max={5} />
        <div className="small muted mt">可复刻性</div><BarRows data={Object.entries(s.scores.reproducibility).map(([k, n]) => ({ k, n }))} color="var(--ok)" max={5} />
        <div className="small muted mt">重要性</div><BarRows data={Object.entries(s.scores.importance).map(([k, n]) => ({ k: '★'.repeat(+k) || k, n }))} color="var(--warn)" max={5} />
      </Card>
    </div>

    <div className="grid g23 mt">
      <Card title="成本与预算" extra={<Btn sm ghost onClick={() => nav('/settings?tab=cost')}>配置</Btn>}>
        {usage.data?.budget ? <>
          <div className="grid g4" style={{ gap: 8 }}>
            <Stat label="累计费用" value={`$${(+(usage.data.calls?.cost || 0)).toFixed(4)}`} sub={`${fmt.n(usage.data.calls?.c || 0)} 次调用`} tone="accent" />
            <Stat label="今日费用" value={`$${(usage.data.budget.dailyCostUsd || 0).toFixed(4)}`} sub={usage.data.budget.dailyLimitUsd > 0 ? `上限 $${usage.data.budget.dailyLimitUsd}` : '未设上限'} tone={usage.data.budget.blocked ? 'err' : undefined} />
            <Stat label="本月费用" value={`$${(usage.data.budget.monthlyCostUsd || 0).toFixed(4)}`} sub={usage.data.budget.monthlyLimitUsd > 0 ? `上限 $${usage.data.budget.monthlyLimitUsd}` : '未设上限'} tone={usage.data.budget.blocked ? 'err' : undefined} />
            <Stat label="熔断状态" value={usage.data.budget.blocked ? '已熔断' : '正常'} sub={usage.data.budget.blocked ? usage.data.budget.reason : '未达日/月上限'} tone={usage.data.budget.blocked ? 'err' : 'ok'} />
          </div>
          {usage.data.budget.blocked && <div className="small mt" style={{ color: 'var(--err)' }}>模型调用已被拒绝，直至调高上限或设为 0 关闭（设置 → 成本预算）。</div>}
        </> : <Empty icon="📊">暂无用量数据</Empty>}
      </Card>
      <Card title="近 14 日用量">
        {usage.data?.byDay?.length ? <div className="log">{usage.data.byDay.map((x, i) => <div key={i} className="log-i"><span className="log-t">{x.d}</span><span>{x.calls} 次 · {fmt.k(x.tokens)} tokens · ${(+(x.cost || 0)).toFixed(4)}</span></div>)}</div> : <Empty icon="📊">暂无调用记录</Empty>}
      </Card>
    </div>

    <div className="grid g23 mt">
      <Card title="AI 学术追踪" extra={<Btn sm ghost onClick={() => nav('/tracker')}>打开</Btn>}>
        <div className="grid g4" style={{ gap: 8 }}>
          {[['追踪条目', T.counts.total], ['已确认', T.counts.confirmed], ['待复核', T.counts.needs_review], ['已精读', T.counts.read], ['重大进展', T.counts.major], ['已解决', T.counts.solved], ['同期交卷', T.bursts.length], ['GitHub 仓库', T.counts.repos]].map(([l, v]) => <Stat key={l} label={l} value={fmt.n(v)} />)}
        </div>
        {T.bursts.length > 0 && <div className="mt small"><b>同期交卷：</b>{T.bursts.map(b => <span key={b.id || b.key} className="pill" style={{ marginRight: 6 }}>{(b.labs || []).join(' / ') || b.title || '—'} · {b.window_start || '—'}~{b.window_end || '—'} · {(b.paper_ids || []).length} 篇</span>)}</div>}
        <div className="muted small mt">上次扫描 {fmt.ago(T.lastScanAt)} · {T.scanning ? '扫描中…' : '空闲'} · {T.backfilled ? '已全量回填' : '尚未回填'}</div>
      </Card>
      <Card title="最近活动"><div className="log">{s.activity.map((e, i) => <div key={i} className="log-i"><span className="log-t">{fmt.date(e.ts).slice(-5)}</span><span className={e.type === 'error' ? 'log-error' : e.type === 'agent' ? 'log-agent' : ''}>{e.type === 'agent' ? '🤖 ' : e.type === 'error' ? '⚠ ' : ''}{e.data.msg || e.data.label || JSON.stringify(e.data).slice(0, 80)}{e.title ? <span className="muted"> · {e.title.slice(0, 40)}</span> : null}</span></div>)}</div></Card>
    </div>
  </>;
}
function KVChain({ title, list }) { return <div><div className="small muted">{title}</div>{list?.length ? <div className="row" style={{ marginTop: 4 }}>{list.map((m, i) => <span key={m} className="pill">{i + 1}. {m}</span>)}</div> : <div className="small muted" style={{ marginTop: 4 }}>无可用模型</div>}</div>; }
export { STATUS_TONE };
