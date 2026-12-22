// AI 学术追踪：御三家实验室 + GitHub 动态；时间线 / 同期交卷 / GitHub / 覆盖审计 / 精读队列
import React, { useEffect, useRef, useState } from 'react';
import { usePoll, useSSE, useDebounced, post, put, qs, fmt, labColor, FIELDS, STATUS } from '../api.js';
import { nav, useApp } from '../app.jsx';
import { Card, Stat, Chip, Btn, Input, Select, Toggle, Modal, Field, Empty, Err, Tabs, Spin, BarRows, Textarea, Fold, LoadGate } from '../ui.jsx';

const STATUS_L = { confirmed: '已确认', rejected: '已排除', needs_review: '待复核' };
const LEVELS = [0, 1, 2, 3];
// 服务端有时把 JSON 数组字段直接解析好返回（如 bursts.labs），有时给原始字符串：统一成数组，避免 JSON.parse 抛错把整页打崩
const arrOf = (v) => { if (Array.isArray(v)) return v; if (v == null || v === '') return []; try { const x = JSON.parse(v); return Array.isArray(x) ? x : []; } catch { return typeof v === 'string' ? [v] : []; } };
// 外部链接协议白名单（台账 BL-34 S-7）：只放行 http/https，防 javascript:/data: 等进入 href / window.open
const safeUrl = (u) => /^https?:\/\//i.test(String(u || '')) ? u : null;
const leanDocUrl = (doc, repo) => {
  if (!doc) return null;
  if (/^https?:\/\//i.test(doc)) return safeUrl(doc);
  return repo ? `https://github.com/${repo}/blob/HEAD/${doc}` : null;
};
// 来源链接统一走协议白名单：不合法 URL 只显示文字、不给可点链接
const srcLinks = (sources) => (sources || []).map(s => {
  const u = safeUrl(s.url);
  const text = `${s.kind === 'primary' ? '原件' : s.kind === 'verification' ? '核验' : '报道'} · ${s.label}`;
  return u ? <a key={s.url} className="small" href={u} target="_blank" rel="noreferrer" title={u}>{text}</a> : <span key={s.url} className="small muted">{text}</span>;
});

export default function Tracker() {
  const { boot, refreshBoot, toast } = useApp();
  const [tab, setTab] = useState('events'); const [f, setF] = useState({ status: '', lab: '', kind: '', major: false, min_level: '', q: '', page: 1 });
  // 轮询按当前 Tab 条件挂载：概览常驻，其余接口只在对应 Tab 活跃时请求（避免根组件 5 路并发轮询）
  const ov = usePoll('/api/tracker/overview', 15000);
  const hubOv = usePoll(tab === 'hubs' || tab === 'events' ? '/api/tracker/hubs?size=1' : null, 30000);
  const repos = usePoll(tab === 'github' ? '/api/tracker/repos' : null, 30000);
  const audit = usePoll(tab === 'audit' ? '/api/tracker/audit' : null, 30000);
  const itemsQ = qs({ ...f, size: 40 });
  const items = usePoll(tab === 'timeline' ? '/api/tracker/items' + qs({ ...f, major: f.major ? 1 : '', size: 40 }) : null, 15000, [itemsQ]);
  const [backfill, setBackfill] = useState(false); const [sched, setSched] = useState(false); const [since, setSince] = useState(''); const [, setBusy] = useState('');
  useSSE('/api/tracker/events', { state: () => ov.refresh(), backfill: () => ov.refresh(), scan: () => { ov.refresh(); hubOv.refresh(); }, hub: () => { ov.refresh(); hubOv.refresh(); } }, []);
  const o = ov.data;
  const tabRef = useRef(null);
  // 切 Tab 时把 Tab 栏滚到视口顶部：顶部概览折叠后 Tab 栏本来就在首屏，展开概览时也能立刻看到内容变化
  useEffect(() => { const el = tabRef.current; if (!el) return; const r = el.getBoundingClientRect(); if (r.top < 0 || r.top > window.innerHeight - 140) el.scrollIntoView({ block: 'start' }); }, [tab]);
  if (!o) return <Card><div className="empty">{ov.error ? <Err msg={'加载失败：' + ov.error} /> : <Spin>加载追踪总览…</Spin>}{ov.error && <div className="row mt" style={{ justifyContent: 'center' }}><Btn sm onClick={() => ov.refresh()}>重试</Btn></div>}</div></Card>;
  const C = o.counts;
  const set = (patch) => setF(s => ({ ...s, ...patch, page: 1 }));
  const act = async (fn, ok) => { try { const res = await fn(); ov.refresh(); items.refresh(); audit.refresh(); refreshBoot(); ok && toast(typeof ok === 'function' ? ok(res) : ok); return res; } catch (e) { toast(e.message, 'err'); } };
  return <>
    <div className="page-h">
      <div><h1>AI 学术追踪</h1><p>追踪 OpenAI / Anthropic / Google DeepMind 与 GitHub 组织；五路发现源并集 → 三级分诊 → 同期交卷 → 自动精读（与手动论文共享统计与图谱）</p></div>
      <div className="actions">
        {o.scanning ? <Btn disabled><Spin>扫描中…</Spin></Btn> : <Btn onClick={() => act(() => post('/api/tracker/scan'), '扫描已启动').then(() => setBusy('scan'))}>立即扫描</Btn>}
        <Btn primary onClick={() => setBackfill(true)}>全量回填历史</Btn>
        <Btn title="按当前规则重评突破等级，并对「AI 署名」条目做双向重判：新命中的改判拒绝，此前被误判的真人作者按其余证据恢复" onClick={() => act(async () => { const r = await post('/api/tracker/rescore'); return r; }, (r) => `重评完成：${r.rescored} 篇升为重大进展（扫描 ${r.scanned}）· AI 署名改判拒绝 ${r.aiRejected} · 误判恢复 ${r.restored}`)}>重评等级与 AI 署名</Btn>
        <Btn onClick={() => act(() => post('/api/tracker/judge', { limit: 40 }), (r) => `已评审 ${r.judged} 条${r.queued ? `，${r.queued} 条转为 Agent 任务` : ''}${r.errors?.length ? `，失败 ${r.errors.length}` : ''}`)}>评审待复核条目</Btn>
        <Btn onClick={() => setSched(true)}>调度设置</Btn>
      </div>
    </div>
    {o.backfilling && <div className="err" style={{ background: 'var(--info-bg)', color: 'var(--info)' }}>⏳ 历史回填进行中：{o.backfillState?.progress?.lab} {o.backfillState?.progress?.mode} · 第 {o.backfillState?.progress?.page} 页 / 共 {o.backfillState?.progress?.total} · 已入库 {o.backfillState?.progress?.n}</div>}
    <Fold storeKey="pf.tracker.overview" defaultOpen={false} title="概览 · 统计与分布" sub={`追踪条目 ${fmt.n(C.total)} · 已确认 ${fmt.n(C.confirmed)} · 待复核 ${fmt.n(C.needs_review)} · 已精读 ${fmt.n(C.read)} · 未精读 ${fmt.n(C.queue)} · 待处理 Agent 任务 ${fmt.n(o.digest?.pending)}`}>
    <div className="grid g4">
      <Stat label="追踪条目" value={fmt.n(C.total)} tone="accent" />
      <Stat label="已确认" value={fmt.n(C.confirmed)} tone="ok" />
      <Stat label="待复核" value={fmt.n(C.needs_review)} tone={C.needs_review ? 'warn' : undefined} />
      <Stat label="重大进展（≥2 级）" value={fmt.n(C.major)} tone="warn" />
      <Stat label="已解决类突破" value={fmt.n(C.solved)} />
      <Stat label="追踪论文已精读" value={fmt.n(C.read)} sub={`排队 ${C.queue} · 精读中 ${C.reading}`} tone="info" onClick={() => nav('/library?source=tracker')} />
      <Stat label="AI 攻克难题条目" value={fmt.n(hubOv.data?.totals?.items)} sub={hubOv.data ? `主结果 ${fmt.n(hubOv.data.totals.results)} · 已精读 ${fmt.n(hubOv.data.totals.read)}` : null} tone="accent" onClick={() => setTab('hubs')} />
      <Stat label="同期交卷事件" value={fmt.n(o.bursts.length)} />
      <Stat label="GitHub 仓库" value={fmt.n(C.repos)} />
    </div>
    <div className="grid g3 mt">
      <Card title="按实验室（已确认）"><BarRows data={aggLab(o.byLab.filter(x => x.status === 'confirmed'))} colorOf={k => labColor(k)} /></Card>
      <Card title="按领域"><BarRows data={o.byField.map(x => ({ k: FIELDS[x.field || x.k] || x.field || x.k, n: x.n ?? x.c }))} color="var(--violet)" /></Card>
      <Card title="按日期（近 14 天）"><BarRows data={(o.byDay || []).slice(-14).map(x => ({ k: x.d || x.date, n: x.n ?? x.c }))} color="var(--info)" max={14} /></Card>
    </div>
    </Fold>
    <div className="tabs-bar mt" ref={tabRef}><Tabs value={tab} onChange={setTab} tabs={[['events', '🧭 事件台账'], ['progress', '📈 进展追踪'], ['hubs', '🎯 AI 攻克开放难题', hubOv.data?.totals?.items], ['timeline', '机构署名论文时间线', items.data?.total], ['bursts', '同期交卷', o.bursts.length], ['github', 'GitHub', repos.data?.items?.length], ['audit', '覆盖审计'], ['queue', '精读队列']]} /></div>
    {tab === 'events' && <EventsPanel />}
    {tab === 'progress' && <ProgressPanel onEdit={() => setTab('events')} />}
    {tab === 'hubs' && <HubPanel labs={o.labs} onRead={ids => act(() => post('/api/tracker/deep-read', { ids }), '已加入精读队列')} />}
    {tab === 'timeline' && (items.error && !items.data ? <Card><Err msg={'加载失败：' + items.error} /><div className="row mt"><Btn sm onClick={() => items.refresh()}>重试</Btn></div></Card> : <Card pad={false}>
      <div className="row" style={{ padding: '12px 14px', borderBottom: '1px solid var(--line2)' }}>
        <Input placeholder="搜索标题 / payload…" value={f.q} onChange={e => set({ q: e.target.value })} style={{ maxWidth: 260 }} />
        <Select value={f.status} onChange={e => set({ status: e.target.value })}><option value="">全部状态</option>{Object.entries(STATUS_L).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
        <Select value={f.lab} onChange={e => set({ lab: e.target.value })}><option value="">全部实验室</option>{(o.labs || []).map(l => <option key={l.id} value={l.id}>{l.name}</option>)}</Select>
        <Select value={f.kind} onChange={e => set({ kind: e.target.value })}><option value="">全部类型</option><option value="paper">论文</option><option value="repo">仓库</option><option value="progress">进展</option><option value="hub">集合仓库条目</option></Select>
        <Select value={f.min_level} onChange={e => set({ min_level: e.target.value })}><option value="">全部等级</option><option value="1">≥1 常规</option><option value="2">≥2 重大</option><option value="3">≥3 突破</option></Select>
        <Toggle checked={f.major} onChange={v => set({ major: v })} label="仅重大进展" />
        <span className="muted small">{fmt.n(items.data?.total)} 条</span>
      </div>
      {items.data?.items.length ? items.data.items.map(it => <TimelineItem key={it.id} it={it} labs={o.labs} onStatus={s => act(() => put('/api/tracker/items/' + it.id, { status: s }), '已更新为 ' + STATUS_L[s])} onRead={() => act(() => post('/api/tracker/deep-read', { ids: [it.paper_id] }), '已加入精读队列')} onVerify={() => act(() => post(`/api/tracker/items/${it.id}/verify`), '已重新核验')} />) : <Empty icon="📡">暂无条目。点击「全量回填历史」进行首次全量搜索（OpenAlex + arXiv 花名册 + GitHub）。</Empty>}
      {items.data?.total > 40 && <div className="row between" style={{ padding: 10, borderTop: '1px solid var(--line2)' }}><Btn sm disabled={f.page <= 1} onClick={() => setF(s => ({ ...s, page: s.page - 1 }))}>上一页</Btn><span className="muted small">第 {f.page} / {Math.ceil(items.data.total / 40)} 页</span><Btn sm disabled={f.page * 40 >= items.data.total} onClick={() => setF(s => ({ ...s, page: s.page + 1 }))}>下一页</Btn></div>}
    </Card>)}
    {tab === 'bursts' && (o.bursts.length ? <div className="grid g2">{o.bursts.map(b => <div key={b.id} className="burst"><div className="row between"><b>{b.title}</b><span className="pill">分数 {b.score}</span></div><div className="small muted mt">窗口 {b.window_start} → {b.window_end} · {arrOf(b.labs).map(l => (o.labs.find(x => x.id === l) || {}).name || l).join(' / ')}</div><div className="row mt">{arrOf(b.paper_ids).slice(0, 6).map(pid => <span key={pid} className="pill" style={{ cursor: 'pointer' }} onClick={() => nav('/library/' + pid)}>论文 …{pid.slice(-5)}</span>)}</div></div>)}</div> : <Card><Empty icon="💥">暂无同期交卷事件（需要 ≥2 个实验室在 72 小时内各发表 ≥3 篇已确认论文）</Empty></Card>)}
    {tab === 'github' && <Card pad={false}>{repos.data?.items?.length ? <div className="tbl-wrap"><table className="tbl"><thead><tr><th>组织</th><th>仓库</th><th>描述</th><th>Stars</th><th>语言</th><th>最近推送</th></tr></thead><tbody>{repos.data.items.map(r => <tr key={r.id}><td><span className="pill">{r.org}</span></td><td>{safeUrl(r.url || r.html_url) ? <a href={safeUrl(r.url || r.html_url)} target="_blank" rel="noreferrer">{r.name}</a> : r.name}</td><td className="muted small">{r.description}</td><td>{fmt.n(r.stars ?? r.stargazers_count)}</td><td>{r.language}</td><td className="muted small">{fmt.ago(r.pushed_at)}</td></tr>)}</tbody></table></div> : <Empty icon="🐙">尚未同步 GitHub 组织仓库</Empty>}</Card>}
    {tab === 'audit' && <Audit a={audit.data} o={o} />}
    {tab === 'queue' && <Queue o={o} onGo={() => nav('/library?source=tracker&status=new')} />}
    <Modal open={backfill} onClose={() => setBackfill(false)} title="首次全量回填" width={560}>
      <p className="small">对每个实验室 × 两种 OpenAlex 模式（机构 ROR / 原始机构串）从起点日期游标分页到今天，再补充 arXiv 花名册、进展短语与 GitHub。OpenAlex 无 Key 时共享 $0.10/日 预算，可能需要分多日完成（预算耗尽会中止并保留进度）。</p>
      <Field label="起始日期（留空用各实验室默认起点）"><Input type="date" value={since} onChange={e => setSince(e.target.value)} /></Field>
      <div className="small muted">当前状态：{o.backfilled ? `已于 ${fmt.day(o.backfilled.at)} 回填` : '尚未回填'} · 调度：{o.schedule?.enabled ? `每日 ${o.schedule.time}` : '关闭'}</div>
      <div className="row right"><Btn onClick={() => setBackfill(false)}>取消</Btn><Btn primary onClick={async () => { try { await post('/api/tracker/backfill', { since: since || undefined }); setBackfill(false); toast('回填已启动'); } catch (e) { toast(e.message, 'err'); } }}>开始回填</Btn></div>
    </Modal>
    <Modal open={sched} onClose={() => setSched(false)} title="追踪调度" width={600}><ScheduleForm s={o.schedule} autoModel={boot.settings?.['tracker.agentOnly'] === false} hasToken={!!boot.settings?.['tracker.githubToken']} onClose={() => setSched(false)} onSave={async (v, autoModel) => { const token = v.githubToken; delete v.githubToken; const settings = { 'tracker.schedule': v, 'tracker.agentOnly': !autoModel };
      if (token) settings['tracker.githubToken'] = token;
      await put('/api/settings', settings); setSched(false); ov.refresh(); refreshBoot(); }} /></Modal>
  </>;
}

const VC = { certified: 'done', lean: 'done', review: 'wait', preprint: 'wait', unverified: 'fail', retracted: 'fail' };
// 事件台账：以「事件」为单位（而不是论文 / 仓库）跟踪 AI 攻克开放难题：自动定位 → 核查确认 → 关联库内材料
function EventsPanel() {
  const { toast, refreshBoot } = useApp();
  const [stage, setStage] = useState(''); const [q, setQ] = useState(''); const [edit, setEdit] = useState(null); const [busy, setBusy] = useState(false);
  // 搜索输入防抖 300ms 再触发请求
  const qDeb = useDebounced(q, 300);
  const d = usePoll('/api/tracker/event-ledger' + qs({ stage, q: qDeb }), 45000, [stage, qDeb]);
  const act = async (fn, ok) => { try { const r = await fn(); d.refresh(); refreshBoot(); ok && toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(e.message, 'err'); } };
  const o = d.data; const S = o?.stats; const rows = o?.items || [];
  const main = rows.filter(r => r.stage !== 'candidate'); const cand = rows.filter(r => r.stage === 'candidate');
  const [shown, setShown] = useState(30); useEffect(() => { setShown(30); }, [qDeb, stage]);
  if (!d.data && d.loading) return <LoadGate q={d} label="加载事件台账…" />;
  if (!d.data) return <LoadGate q={d} />;
  return <>
    <Fold className="note" storeKey="pf.tracker.note.events" defaultOpen={false} title="口径说明 · 点击展开" sub="按事件跟踪：先定位再核查">
      同一类事件的发布形态不同——官方集合仓库、研究者个人网站、机构官网 + 独立仓库、数学家 / 物理学家借助模型写的 arXiv 预印本。所以按<b>事件</b>跟踪：<b>先定位再核查</b>。「验证状态」只描述核验到了哪一步（社区认证 / 有 Lean 核验 / 专家审读中 / 仅预印本），不代表数学共同体已接受。
    </Fold>
    <div className="grid g4 mt">
      <Stat label="已核查事件" value={fmt.n(S?.verified)} tone="accent" />
      <Stat label="待核查线索" value={fmt.n(S?.seed)} tone={S?.seed ? 'warn' : undefined} />
      <Stat label="自动定位的候选" value={fmt.n(S?.candidate)} tone={S?.candidate ? 'warn' : undefined} sub="arXiv 上同时提到 Lean / 形式化与具体模型" />
      <Stat label="已关联库内材料" value={fmt.n(S?.linked)} sub={o?.lastScan ? `上次检索 ${fmt.ago(o.lastScan.at)} · 命中 ${o.lastScan.found} 篇` : '尚未运行 arXiv 检索'} />
    </div>
    <Card pad={false} className="mt" title={`事件（${main.length}）`} extra={<div className="row"><Input placeholder="搜索事件 / 主导方 / 状态…" value={q} onChange={e => setQ(e.target.value)} style={{ maxWidth: 220 }} /><Select value={stage} onChange={e => setStage(e.target.value)}><option value="">全部阶段</option>{Object.entries(o?.stage || {}).filter(([k]) => k !== 'dismissed').map(([k, v]) => <option key={k} value={k}>{v}</option>)}<option value="dismissed">已忽略</option></Select><Btn sm onClick={() => setEdit({ stage: 'verified' })}>＋ 新增事件</Btn><Btn sm primary disabled={busy} onClick={async () => { setBusy(true); await act(() => post('/api/tracker/events/scan', {}), r => r.started ? 'arXiv 检索已启动（后台进行，完成后自动刷新）' : `检索到 ${r.found} 篇，新增候选 ${r.fresh}${r.errors?.length ? `，${r.errors.length} 个分类失败` : ''}`); setBusy(false); }}>{busy ? <Spin>检索中…</Spin> : '立即检索 arXiv'}</Btn></div>}>
      {main.length ? main.slice(0, shown).map(ev => <EventRow key={ev.id} ev={ev} labels={o} onEdit={() => setEdit(ev)} onVerify={() => act(() => post(`/api/tracker/events/${ev.id}/verify`), r => r.taskId ? '已生成核查任务，等待 Agent 领取' : r.reason)} onDismiss={() => act(() => put(`/api/tracker/events/${ev.id}`, { stage: 'dismissed' }), '已忽略')} />) : <Empty icon="🧭">暂无事件</Empty>}
      {main.length > shown && <div className="row between" style={{ padding: '10px 14px', borderTop: '1px solid var(--line2)' }}><span className="muted small">已显示 {shown} / 共 {main.length} 条</span><Btn sm onClick={() => setShown(n => n + 30)}>显示更多</Btn></div>}
    </Card>
    <Card pad={false} className="mt" title={`自动定位的候选（${cand.length}）`}>
      {!stage && <div className="small muted" style={{ padding: '10px 14px 0' }}>来自 arXiv 检索：摘要同时出现「Lean / 形式化 / Mathlib」与具体模型名（Gemini、GPT、Claude、AlphaProof…），且有证明发现类动词。多为噪音，需逐条核查后才能成为事件。</div>}
      {cand.length ? cand.slice(0, 60).map(ev => <div key={ev.id} className="timeline-i">
        <div style={{ width: 86 }}><div className="mono small">{ev.date || '—'}</div></div>
        <div style={{ minWidth: 0 }}>
          <b className="paper-t" onClick={() => { const u = safeUrl(ev.sources?.[0]?.url); if (u) window.open(u, '_blank'); }}>{ev.problem}</b>
          <div className="small muted">{ev.lead}</div>
          <div className="small mt" style={{ color: 'var(--tx2)', maxHeight: 48, overflow: 'hidden' }}>{ev.payload?.abstract?.slice(0, 360)}</div>
        </div>
        <div className="row nowrap">
          <Btn sm primary onClick={() => act(() => post(`/api/tracker/events/${ev.id}/verify`), r => r.taskId ? '已生成核查任务，等待 Agent 领取' : r.reason)}>核查</Btn>
          <Btn sm onClick={() => act(() => put(`/api/tracker/events/${ev.id}`, { stage: 'seed' }), '已转为待核查事件')}>成为事件</Btn>
          <Btn sm ghost disabled={busy} onClick={() => act(async () => { const r = await post('/api/import/link', { url: `https://arxiv.org/abs/${ev.payload.arxiv_id}` }); const pid = r.id || r.paper?.id; if (pid) await put(`/api/tracker/events/${ev.id}`, { stage: 'seed', paper_ids: [...(ev.paper_ids || []), pid] }); return r; }, '已导入论文库并关联')}>导入</Btn>
          <Btn sm ghost onClick={() => act(() => put(`/api/tracker/events/${ev.id}`, { stage: 'dismissed' }), '已忽略')}>忽略</Btn>
        </div>
      </div>) : <div className="small muted" style={{ padding: 12 }}>暂无候选</div>}
    </Card>
    {edit && <Modal open onClose={() => setEdit(null)} title={edit.id ? '编辑事件' : '新增事件'} width={680}><EventForm ev={edit} labels={o} onClose={() => setEdit(null)} onSave={async v => { await (edit.id ? put(`/api/tracker/events/${edit.id}`, v) : post('/api/tracker/events', v)); setEdit(null); d.refresh(); toast('已保存'); }} /></Modal>}
  </>;
}
function EventRow({ ev, labels, onEdit, onVerify, onDismiss }) {
  const [open, setOpen] = useState(false);
  const vc = labels?.verify || {}; const cc = labels?.channel || {}; const sc = labels?.stage || {};
  return <div className="timeline-i">
    <div style={{ width: 86 }}><div className="mono small">{ev.date || '—'}</div><div className="small muted">{cc[ev.channel] || ev.channel || ''}</div></div>
    <div style={{ minWidth: 0 }}>
      <div className="row"><b className="paper-t" onClick={() => setOpen(v => !v)}>{ev.problem}</b><Chip status={ev.stage === 'verified' ? 'done' : 'wait'} label={sc[ev.stage] || ev.stage} /><Chip status={VC[ev.verification] || 'idle'} label={vc[ev.verification] || ev.verification || '未标注'} /></div>
      <div className="paper-m"><span>主导：{ev.lead || '—'}</span><span>AI：{ev.ai || '—'}</span>{ev.papers?.length ? <span className="pill" style={{ cursor: 'pointer' }} onClick={() => setOpen(v => !v)}>库内相关 {ev.papers.length}</span> : null}{(() => { const stale = !ev.checked_at || Date.now() - new Date(ev.checked_at).getTime() > 48 * 3600e3; return ev.checked_at ? <span className="small" style={{ color: stale ? 'var(--warn)' : undefined }} title={stale ? '超过 48 小时未复核' : ''}>复核于 {fmt.ago(ev.checked_at)}</span> : <span className="small" style={{ color: 'var(--warn)' }}>未复核</span>; })()}</div>
      {ev.status && <div className="small mt" style={{ color: 'var(--tx2)' }}>{ev.status}</div>}
      {ev.gap && <div className="small mt"><span className="muted">剩余缺口：</span>{ev.gap}</div>}
      {(open || ev.papers?.length <= 6) && ev.papers?.length > 0 && <div className="row mt" style={{ gap: 4, flexWrap: 'wrap' }}>{ev.papers.slice(0, 40).map(p => <span key={p.id} className="pill" title={p.title} style={{ cursor: 'pointer', maxWidth: 320, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} onClick={() => nav('/library/' + p.id)}>{p.tkind === 'hub' ? '🎯' : '📄'} {p.title}{p.role === 'principal' ? ' ★' : ''}</span>)}{ev.papers.length > 40 && <span className="muted small">…共 {ev.papers.length}</span>}</div>}
      <div className="row mt" style={{ gap: 8 }}>{srcLinks(ev.sources)}</div>
      {ev.notes && <div className="small muted mt">备注：{ev.notes}</div>}
    </div>
    <div className="row nowrap"><Btn sm primary onClick={onVerify}>核查</Btn><Btn sm ghost onClick={onEdit}>编辑</Btn>{ev.stage !== 'verified' && <Btn sm ghost onClick={onDismiss}>忽略</Btn>}</div>
  </div>;
}
function EventForm({ ev, labels, onClose, onSave }) {
  const [f, setF] = useState({ ...ev, sourcesText: (ev.sources || []).map(s => `${s.label} | ${s.url} | ${s.kind || 'secondary'}`).join('\n') });
  const set = (k) => (e) => setF(s => ({ ...s, [k]: e.target ? e.target.value : e }));
  const src = (k) => (e) => setF(s => ({ ...s, [k]: e.target.value, sourcesText: s.sourcesText }));
  const VC = labels?.verify || {}; const CC = labels?.channel || {}; const SC = labels?.stage || {};
  return <div className="grid" style={{ gap: 10 }}>
    <Field label="问题"><Input value={f.problem || ''} onChange={set('problem')} /></Field>
    <div className="grid g3"><Field label="主导方"><Input value={f.lead || ''} onChange={set('lead')} /></Field><Field label="AI / 模型"><Input value={f.ai || ''} onChange={set('ai')} /></Field><Field label="关键日期"><Input type="date" value={f.date || ''} onChange={set('date')} /></Field></div>
    <Field label="状态（核验到了哪一步）"><Textarea rows={3} value={f.status || ''} onChange={set('status')} /></Field>
    <Field label="剩余缺口"><Textarea rows={2} value={f.gap || ''} onChange={set('gap')} /></Field>
    <div className="grid g3"><Field label="验证状态"><Select value={f.verification || ''} onChange={set('verification')}><option value="">未标注</option>{Object.entries(VC).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field><Field label="发布渠道"><Select value={f.channel || ''} onChange={set('channel')}><option value="">未标注</option>{Object.entries(CC).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field><Field label="阶段"><Select value={f.stage || 'seed'} onChange={set('stage')}>{Object.entries(SC).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field></div>
    <Field label="自动关联正则" hint="在集合仓库条目和已精读论文的标题 / 摘要里匹配"><Input value={f.match || ''} onChange={set('match')} className="mono" /></Field>
    <Field label="来源（每行一条：标签 | 网址 | primary / verification / secondary）"><Textarea rows={4} value={f.sourcesText || ''} onChange={src('sourcesText')} /></Field>
    <Field label="备注"><Textarea rows={2} value={f.notes || ''} onChange={set('notes')} /></Field>
    <div className="row right"><Btn onClick={onClose}>取消</Btn><Btn primary onClick={() => { const { sourcesText, papers: _papers, auto_ids: _auto_ids, ...rest } = f; const sources = sourcesText.split('\n').map(l => l.split('|').map(x => x.trim())).filter(a => a[1]).map(a => ({ label: a[0] || a[1], url: a[1], kind: a[2] || 'secondary' })); onSave({ ...rest, sources, paper_ids: ev.paper_ids || [] }); }}>保存</Btn></div>
  </div>;
}
// 进展追踪：这些事件的进展以天计，这里用时间轴 + 核验阶梯 + 关联论文精读状态来呈现
const MK = { claim: ['主张 / 发布', 'var(--accent)'], verify: ['机器核验', 'var(--ok)'], review: ['评审 / 社区', 'var(--info)'], readable: ['可读材料', 'var(--violet)'], retract: ['撤回 / 更正', 'var(--err)'], dispute: ['争议', 'var(--warn)'] };
const LADDER = [
  ['claim', '发布主张'], ['verify', '机器核验'], ['review', '社区认证 / 专家评审'], ['readable', '人类可读材料'], ['accept', '同行评议 / 机构认定'],
];
const dayX = (ds, T0, T1) => Math.min(100, Math.max(0, ((+new Date(ds) - T0) / (T1 - T0)) * 100));
function ProgressPanel({ onEdit }) {
  const { toast, refreshBoot } = useApp();
  const d = usePoll('/api/tracker/event-ledger', 60000, []);
  const [sel, setSel] = useState(null);
  const o = d.data; const evs = (o?.items || []).filter(e => e.stage === 'verified' || e.stage === 'seed');
  const cur = evs.find(e => e.id === sel) || evs[0] || null;   // 默认选中第一个（最新、最受关注的事件）
  const T0 = +new Date('2026-08-01'); const T1 = Math.max(+new Date('2026-12-10'), Date.now() + 5 * 864e5);
  const months = []; for (let t = new Date('2026-08-01'); +t < T1; t = new Date(t.getFullYear(), t.getMonth() + 1, 1)) months.push(t);
  const read = async (ids) => { try { const r = await post('/api/tracker/deep-read', { ids }); refreshBoot(); d.refresh(); toast(`已启动 ${r.started.filter(x => !x.error).length} 个精读运行${r.started.some(x => x.error) ? '，部分未启动：' + r.started.find(x => x.error).error : ''}`); } catch (e) { toast(e.message, 'err'); } };
  const ladderOf = (ev) => { const ms = ev.milestones || []; const has = (k) => ms.some(m => m.kind === k); const st = {}; st.claim = 'done'; st.verify = has('verify') || ['lean', 'certified'].includes(ev.verification) ? 'done' : 'todo'; st.review = has('review') || ev.verification === 'certified' ? 'done' : ev.verification === 'review' ? 'doing' : 'todo'; st.readable = has('readable') ? 'done' : 'todo'; st.accept = has('accept') ? 'done' : 'todo'; if (ev.verification === 'unverified') st.claim = 'doing'; if (has('retract') || ev.verification === 'retracted') { st.claim = 'warn'; } return st; };
  const doneN = (ev) => Object.values(ladderOf(ev)).filter(v => v === 'done').length;
  if (!d.data) return <LoadGate q={d} label="加载进展时间轴…" />;
  if (d.error && !evs.length) return <LoadGate q={{ error: d.error, refresh: d.refresh }} />;
  return <>
    <Fold className="note" storeKey="pf.tracker.note.progress" defaultOpen={false} title="口径说明 · 五道关：发布 → 机器核验 → 社区认证 → 人类可读材料 → 同行评议 / 机构认定" sub="按阶梯呈现每个事件走到了哪一步">
      同一事件从「发布主张」到「数学共同体接受」要经过五道关：发布 → 机器核验 → 社区认证 / 专家评审 → 人类可读材料 → 同行评议 / 机构认定。下面按这个阶梯呈现每个事件走到了哪一步；点一行看里程碑、来源和关联论文的精读状态。
    </Fold>
    <Card pad={false} className="mt" title="时间轴（2026-08 → 今天）" extra={<div className="row" style={{ gap: 10 }}>{Object.entries(MK).map(([k, [l, c]]) => <span key={k} className="small muted"><i style={{ display: 'inline-block', width: 8, height: 8, borderRadius: 4, background: c, marginRight: 4 }} />{l}</span>)}</div>}>
      <div style={{ padding: '10px 14px 14px' }}>
        <div className="row" style={{ marginLeft: 190, position: 'relative', height: 18 }}>
          {months.map(m => <span key={+m} className="small muted mono" style={{ position: 'absolute', left: dayX(m, T0, T1) + '%', transform: 'translateX(2px)' }}>{m.getMonth() + 1}月</span>)}
        </div>
        {evs.map(ev => { return <div key={ev.id} className="row" style={{ height: 26, cursor: 'pointer', background: (sel || evs[0]?.id) === ev.id ? 'var(--info-bg)' : undefined }} onClick={() => setSel(ev.id)}>
          <div className="small" style={{ width: 190, flex: 'none', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={ev.problem}>{ev.problem}</div>
          <div style={{ position: 'relative', flex: 1, height: 26, borderTop: '1px dashed var(--line2)' }}>
            {months.map(m => <i key={+m} style={{ position: 'absolute', left: dayX(m, T0, T1) + '%', top: 0, bottom: 0, width: 1, background: 'var(--line)' }} />)}
            {ev.date && <i title={ev.date} style={{ position: 'absolute', left: `calc(${dayX(ev.date, T0, T1)}% - 5px)`, top: 8, width: 10, height: 10, borderRadius: 5, background: 'var(--accent)' }} />}
            {(ev.milestones || []).map((m, i) => <i key={i} title={`${m.date} · ${MK[m.kind]?.[0] || m.kind}：${m.label}`} style={{ position: 'absolute', left: `calc(${dayX(m.date, T0, T1)}% - 4px)`, top: 9, width: 8, height: 8, borderRadius: 4, background: MK[m.kind]?.[1] || 'var(--tx3)' }} />)}
            <i style={{ position: 'absolute', left: dayX(new Date(), T0, T1) + '%', top: 2, bottom: 2, width: 2, background: 'var(--warn)' }} />
          </div>
          <span className="small muted" style={{ width: 56, textAlign: 'right', flex: 'none' }}>{doneN(ev)}/5</span>
        </div>; })}
      </div>
    </Card>
    {cur && <Card pad={false} className="mt" title={cur.problem} extra={<Btn sm onClick={onEdit}>在台账中编辑</Btn>}>
      <div style={{ padding: '12px 14px' }}>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}><Chip status={cur.stage === 'verified' ? 'done' : 'wait'} label={(o.stage || {})[cur.stage] || cur.stage} /><Chip status={VC[cur.verification] || 'idle'} label={(o.verify || {})[cur.verification] || '未标注'} />{cur.date && <span className="small muted mono">{cur.date}</span>}{cur.checked_at && <span className="small muted">复核于 {fmt.ago(cur.checked_at)}</span>}</div>
        <div className="row mt" style={{ gap: 6, flexWrap: 'wrap' }}>{LADDER.map(([k, l], i) => { const s = ladderOf(cur)[k]; return <React.Fragment key={k}><span className="pill" style={{ color: s === 'done' ? 'var(--ok)' : s === 'doing' ? 'var(--info)' : s === 'warn' ? 'var(--warn)' : 'var(--tx3)', borderColor: s === 'todo' ? 'var(--line2)' : undefined }}>{s === 'done' ? '✓ ' : s === 'doing' ? '◐ ' : ''}{l}</span>{i < LADDER.length - 1 && <span className="muted">→</span>}</React.Fragment>; })}</div>
        <div className="grid g2 mt">
          <div>
            <div className="small" style={{ color: 'var(--tx2)' }}>{cur.status}</div>
            {cur.gap && <div className="small mt"><span className="muted">剩余缺口：</span>{cur.gap}</div>}
            <div className="small mt"><span className="muted">主导：</span>{cur.lead || '—'}<span className="muted"> ｜ AI：</span>{cur.ai || '—'}</div>
            <div className="small mt" style={{ fontWeight: 600 }}>里程碑</div>
            {(cur.milestones || []).length ? [...(cur.milestones || [])].sort((a, b) => (a.date || '').localeCompare(b.date || '')).map((m, i) => <div key={i} className="row" style={{ gap: 8, padding: '3px 0', borderBottom: '1px solid var(--line)' }}><i style={{ flex: 'none', width: 8, height: 8, borderRadius: 4, marginTop: 5, background: MK[m.kind]?.[1] || 'var(--tx3)' }} /><span className="mono small muted" style={{ width: 80, flex: 'none' }}>{m.date}</span><span className="small" style={{ color: 'var(--tx2)' }}>{m.label}</span></div>) : <div className="small muted">尚未记录里程碑</div>}
            <div className="row mt" style={{ gap: 8, flexWrap: 'wrap' }}>{srcLinks(cur.sources)}</div>
          </div>
          <div>
            <div className="row between"><span className="small" style={{ fontWeight: 600 }}>关联论文与可读材料（{cur.papers?.length || 0}）</span>{cur.papers?.some(p => p.status !== 'read') && <Btn sm primary onClick={() => read(cur.papers.filter(p => p.status === 'new' || p.status === 'failed').map(p => p.id))}>精读未读材料</Btn>}</div>
            {cur.papers?.length ? cur.papers.map(p => <div key={p.id} className="row" style={{ gap: 8, padding: '5px 0', borderBottom: '1px solid var(--line)' }}>
              <span className="dot" style={{ background: p.status === 'read' ? 'var(--ok)' : p.status === 'waiting_agent' || p.status === 'running' ? 'var(--info)' : 'var(--tx3)', flex: 'none' }} />
              <div style={{ minWidth: 0, flex: 1 }}><div className="small paper-t" onClick={() => nav('/library/' + p.id)}>{p.tkind === 'hub' ? '🎯 ' : (p.collections || []).includes('event-materials') ? '📄 ' : ''}{p.title}</div>
                {p.one_line && <div className="small muted">💡 {p.one_line}</div>}</div>
              <span className="small muted" style={{ flex: 'none' }}>{p.pages ? `${p.pages} 页` : ''} · {STATUS[p.status]?.[0] || p.status}</span>
            </div>) : <div className="small muted">库里没有关联材料</div>}
          </div>
        </div>
      </div>
    </Card>}
  </>;
}
const aggLab = (rows, labs = []) => Object.entries(rows.reduce((m, x) => { const k = (labs.find(l => l.id === x.lab) || {}).name || x.lab || '未归属'; m[k] = (m[k] || 0) + (x.n ?? x.c ?? 1); return m; }, {})).map(([k, n]) => ({ k, n })).sort((a, b) => b.n - a.n);
const ORIGIN_C = { ai: ['AI 发现的结果', 'var(--err)'], formalization: ['AI 对人类论文的形式化', 'var(--info)'], collab: ['人机协作', 'var(--violet)'] };
// 集合仓库标签页：OpenAI / Anthropic / DeepMind 集中放在 GitHub 上的「AI 攻克开放难题」成果。
// 所有"已解决"都是仓库自述，这里只转述并标注验证状态（有 Lean 形式化 / 未形式化），不替数学共同体背书。
function HubPanel({ labs, onRead }) {
  const { toast } = useApp();
  const [f, setF] = useState({ hub: '', origin: '', verified: '', role: 'principal', solved: false, min_level: '', q: '', sort: 'date', page: 1 });
  const qDeb = useDebounced(f.q, 300);
  const key = qs({ ...f, q: qDeb, solved: f.solved ? 1 : '', size: 40 });
  const d = usePoll('/api/tracker/hubs' + key, 30000, [key]);
  const [busy, setBusy] = useState(false);
  const set = (patch) => setF(s => ({ ...s, ...patch, page: 1 }));
  const scan = async (ids) => { setBusy(true); try { const r = await post('/api/tracker/hubs/scan', { ids }); toast(r.started ? '已启动重扫（后台进行，完成后自动刷新）' : `已重扫 ${r.hubs ? Object.keys(r.hubs).length : 0} 个仓库`); d.refresh(); } catch (e) { toast(e.message, 'err'); } finally { setBusy(false); } };
  const o = d.data; const T = o?.totals; const R = o?.rate;
  const labName = (id) => (labs || []).find(l => l.id === id)?.name || id || '—';
  const byLab = {}; (T?.byLab || []).forEach(x => { byLab[labName(x.lab)] = x.n; });
  if (!o) return <LoadGate q={d} label="加载集合仓库条目…" />;
  return <>
    <Fold className="note" storeKey="pf.tracker.note.hubs" defaultOpen={false} title="口径说明 · 点击展开" sub="「已解决 / 突破」均为仓库自述，非数学共同体认可">
      ⚠️ 下面的「已解决」「突破」都是<b>仓库自述</b>，本工具只做转述并标注验证状态（有 Lean 机器检验 / 未形式化），不代表已被数学共同体认可。贡献方式分三类：AI 发现的结果、AI 对人类论文的形式化、人机协作——请注意区分，形式化 ≠ 定理是 AI 发现的。
    </Fold>
    <div className="grid g4 mt">
      <Stat label="主结果（结果族 / 项目 / 题目）" value={fmt.n(T?.results)} tone="accent" />
      <Stat label="条目总数（含配套手稿）" value={fmt.n(T?.items)} sub={`手稿 ${fmt.n(T?.manuscripts)}`} />
      <Stat label="有 Lean 形式化" value={fmt.n(T?.lean)} tone="ok" sub={`未形式化 ${fmt.n(T?.unformalized)}`} />
      <Stat label="自述已解决 / 否定" value={fmt.n(T?.solved)} tone="warn" sub={`已精读 ${fmt.n(T?.read)}`} />
    </div>
    <div className="grid g3 mt">
      <Card title="按实验室"><BarRows data={Object.entries(byLab).map(([k, n]) => ({ k, n }))} colorOf={k => labColor(k)} /></Card>
      <Card title="按贡献方式"><BarRows data={(T?.byOrigin || []).map(x => ({ k: (o?.origins || {})[x.o] || x.o || '未标注', n: x.n }))} color="var(--violet)" /></Card>
      <Card title="GitHub 限额"><KV2 items={[['认证', o?.rate?.hasToken ? '已配置 Token' : '未配置（共享 60 次/小时）'], ['剩余 / 上限', R?.remaining != null ? `${R.remaining} / ${R.limit}` : '—'], ['重置', R?.resetAt ? `${Math.max(0, Math.round((new Date(R.resetAt) - Date.now()) / 60000))} 分钟后` : '—'], ['最近重扫', o?.lastScan?.at ? fmt.ago(o.lastScan.at) : '尚未扫描']]} /></Card>
    </div>
    <div className="grid g3 mt">
      {(o?.hubs || []).map(h => <Card key={h.id} title={safeUrl(h.url) ? <a href={safeUrl(h.url)} target="_blank" rel="noreferrer">{h.name}</a> : h.name} extra={<Chip status={h.status === 'error' ? 'fail' : h.status === 'ok' ? 'done' : 'idle'} label={h.status || '未扫描'} />}>
        <div className="small" style={{ color: labColor(hubName(null, { repo: h.repo })) }}>{h.model}</div>
        <div className="small muted mt mono">{h.repo}</div>
        <div className="row mt" style={{ gap: 12 }}><span className="small">条目 <b>{fmt.n(h.counts?.items)}</b></span><span className="small">已精读 <b>{fmt.n(h.counts?.read)}</b></span>{h.stats?.results != null && <span className="small">主结果 <b>{fmt.n(h.stats.results)}</b></span>}{h.stats?.lean != null && <span className="small">Lean <b>{fmt.n(h.stats.lean)}</b></span>}</div>
        {h.last_run && <div className="small muted mt">上次扫描 {fmt.ago(h.last_run)}{h.stats?.fresh != null ? ` · 新增 ${h.stats.fresh} · 更新 ${h.stats.updated}` : ''}</div>}
        {h.log && h.status !== 'ok' && <div className="small" style={{ color: 'var(--err)' }}>{String(h.log).slice(0, 160)}</div>}
        <div className="small muted mt" style={{ maxHeight: 72, overflow: 'hidden' }}>{h.notice}</div>
        <div className="row mt"><Btn sm onClick={() => scan([h.id])} disabled={o?.scanning || busy}>{o?.scanning ? '扫描中…' : '重扫此仓库'}</Btn></div>
      </Card>)}
    </div>
    <Card pad={false} className="mt" title="条目" extra={<Btn sm primary onClick={() => scan()} disabled={o?.scanning || busy}>{o?.scanning ? <Spin>扫描中…</Spin> : '立即重扫全部'}</Btn>}>
      <div className="row" style={{ padding: '12px 14px', borderBottom: '1px solid var(--line2)', flexWrap: 'wrap' }}>
        <Input placeholder="搜索标题 / 陈述…" value={f.q} onChange={e => set({ q: e.target.value })} style={{ maxWidth: 240 }} />
        <Select value={f.hub} onChange={e => set({ hub: e.target.value })}><option value="">全部仓库</option>{(o?.hubs || []).map(h => <option key={h.id} value={h.id}>{h.name}</option>)}</Select>
        <Select value={f.origin} onChange={e => set({ origin: e.target.value })}><option value="">全部贡献方式</option>{Object.entries(o?.origins || {}).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
        <Select value={f.verified} onChange={e => set({ verified: e.target.value })}><option value="">全部验证状态</option><option value="lean">有 Lean 形式化</option><option value="unformalized">未形式化</option></Select>
        <Select value={f.min_level} onChange={e => set({ min_level: e.target.value })}><option value="">全部等级</option><option value="2">≥2 重大</option><option value="3">≥3 自述解决 / 否定</option></Select>
        <Select value={f.sort} onChange={e => set({ sort: e.target.value })}><option value="date">按日期</option><option value="level">按等级</option><option value="family">按结果族</option></Select>
        <Toggle checked={f.role === 'principal'} onChange={v => set({ role: v ? 'principal' : '' })} label="仅主结果（不含配套手稿）" />
        <Toggle checked={f.solved} onChange={v => set({ solved: v })} label="仅自述已解决" />
        <span className="muted small">{fmt.n(o?.total)} 条</span>
      </div>
      {o?.items?.length ? o.items.map(it => <HubItem key={it.id} it={it} labs={labs} onRead={() => onRead([it.paper_id])} />) : <Empty icon="🎯">暂无集合仓库条目。点击「立即重扫全部」拉取三个仓库的目录（约 10 秒，不消耗 GitHub 限额）。</Empty>}
      {o?.total > 40 && <div className="row between" style={{ padding: 10, borderTop: '1px solid var(--line2)' }}><Btn sm disabled={f.page <= 1} onClick={() => setF(s => ({ ...s, page: s.page - 1 }))}>上一页</Btn><span className="muted small">第 {f.page} / {Math.ceil(o.total / 40)} 页</span><Btn sm disabled={f.page * 40 >= o.total} onClick={() => setF(s => ({ ...s, page: s.page + 1 }))}>下一页</Btn></div>}
    </Card>
  </>;
}
function HubItem({ it, labs, onRead }) {
  const p = it.payload || {}; const hub = hubName(it, p); const oc = ORIGIN_C[p.origin] || [p.originLabel || p.origin || '未标注', 'var(--tx2)'];
  const fam = p.family || {}; const lean = p.verification === 'lean'; const lab = (labs || []).find(l => l.id === it.lab);
  const text = p.statement || it.abstract || p.background || fam.description || '';
  const [open, setOpen] = useState(false);
  return <div className="timeline-i">
    <div style={{ width: 86 }}><div className="mono small">{it.event_date || '—'}</div>{fam.num != null && <div className="small muted mono">#${fam.num}</div>}</div>
    <div style={{ minWidth: 0 }}>
      <div className="row"><span className="dot" style={{ background: labColor(lab?.name || it.lab) }} /><b className="paper-t" onClick={() => { if (it.paper_id) return nav('/library/' + it.paper_id); const u = safeUrl(p.url); if (u) window.open(u, '_blank'); }}>{it.title || p.title || '(无标题)'}</b>{p.role === 'companion' && <span className="pill">配套手稿</span>}</div>
      <div className="paper-m"><span style={{ color: labColor(lab?.name || it.lab) }}>{lab?.name || it.lab || '—'}</span><span className="pill">{hub}</span><span className="pill" style={{ color: oc[1] }}>{oc[0]}</span><Chip status={lean ? 'done' : 'wait'} label={lean ? 'Lean 形式化' : '未形式化'} />{it.field && <span>{FIELDS[it.field] || it.field}</span>}<span className="lvl">{LEVELS.map(l => <i key={l} className={it.breakthrough_level > l ? 'on' : ''} />)}</span>{it.is_solved ? <span className="pill" style={{ color: 'var(--warn)' }}>仓库自述：已解决</span> : null}</div>
      {text && <div className="small mt" style={{ color: 'var(--tx2)', maxHeight: open ? undefined : 66, overflow: 'hidden', cursor: 'pointer' }} onClick={() => setOpen(v => !v)}>{open ? text : text.slice(0, 420)}{!open && text.length > 420 ? '… ' : ''}{text.length > 420 && <span className="muted">{open ? '收起' : '展开'}</span>}</div>}
      {fam.size > 1 && <div className="small muted mt">{(p.repo || '').includes('openai/') ? '结果族共' : '同组共'} {fam.size} {(p.repo || '').includes('openai/') ? '份手稿' : `项（${fam.title}）`}</div>}
      {p.attribution?.length > 0 && <div className="small muted mt">仓库自述：{p.attribution.join('；')}</div>}
      {it.reading?.one_line && <div className="small mt">💡 {it.reading.one_line}</div>}
      <div className="row mt" style={{ gap: 6 }}>
        {safeUrl(p.url) && <a className="small" href={safeUrl(p.url)} target="_blank" rel="noreferrer">来源</a>}
        {safeUrl(p.statementUrl) && <a className="small" href={safeUrl(p.statementUrl)} target="_blank" rel="noreferrer">原问题</a>}
        {leanDocUrl(fam.leanDoc, p.repo) && <a className="small" href={leanDocUrl(fam.leanDoc, p.repo)} target="_blank" rel="noreferrer">Lean 文档</a>}
      </div>
    </div>
    <div className="row nowrap">{it.paper_id && it.p_status !== 'read' && <Btn sm primary onClick={onRead}>精读</Btn>}{it.p_status === 'read' && <span className="small muted">已精读</span>}</div>
  </div>;
}
const hubName = (it, p) => (p.repo || '').includes('openai/') ? 'OpenAI' : (p.repo || '').includes('anthropic') ? 'Anthropic' : (p.repo || '').includes('deepmind') ? 'DeepMind' : p.hub || it.lab || '—';
function TimelineItem({ it, labs, onStatus, onRead, onVerify }) {
  const p = it.payload || {}; const srcs = p.sources || (p.source ? [p.source] : []);
  const title = it.paper_title || p.title || (p.org && p.name ? `${p.org}/${p.name}` : p.name || null);
  const lab = labs.find(l => l.id === it.lab);
  return <div className="timeline-i">
    <div><div className="mono small">{it.event_date || '—'}</div>{it.late ? <span className="pill" style={{ color: 'var(--warn)' }}>晚到</span> : null}</div>
    <div style={{ minWidth: 0 }}>
      <div className="row"><span className="dot" style={{ background: labColor(lab?.name || it.lab) }} /><b className="paper-t" onClick={() => { if (it.paper_id) return nav('/library/' + it.paper_id); const u = safeUrl(p.url); if (u) window.open(u, '_blank'); }}>{title || '(无标题)'}</b>{it.p_doi || p.doi ? <a className="small" href={'https://doi.org/' + (it.p_doi || p.doi)} target="_blank" rel="noreferrer">DOI</a> : null}{it.arxiv_id ? <a className="small" href={'https://arxiv.org/abs/' + it.arxiv_id} target="_blank" rel="noreferrer">arXiv</a> : null}</div>
      <div className="paper-m"><Chip status={it.status === 'confirmed' ? 'done' : it.status === 'rejected' ? 'fail' : 'wait'} label={STATUS_L[it.status] || it.status} /><span style={{ color: labColor(lab?.name || it.lab) }}>{lab?.name || it.lab || '—'}</span>{it.field && <span>{FIELDS[it.field] || it.field}</span>}{it.kind && it.kind !== 'paper' && <span className="pill">{it.kind}</span>}<span className="lvl">{LEVELS.map(l => <i key={l} className={it.breakthrough_level > l ? 'on' : ''} />)}</span>{it.is_solved ? <span className="pill" style={{ color: 'var(--ok)' }}>已解决</span> : null}</div>
      <div className="small mt" style={{ color: 'var(--tx2)' }}>{it.reason || p.reason}</div>
      {it.abstract && <div className="small muted mt" style={{ maxHeight: 44, overflow: 'hidden' }}>{it.abstract}</div>}
      <div className="row mt" style={{ gap: 4 }}>{srcs.map(s => <span key={s} className="pill">{s}</span>)}{it.reading?.one_line && <span className="small muted">💡 {it.reading.one_line}</span>}</div>
    </div>
    <div className="row nowrap">
      {it.kind === 'paper' && it.status !== 'confirmed' && <Btn sm onClick={() => onStatus('confirmed')}>确认</Btn>}
      {it.kind === 'paper' && it.status !== 'rejected' && <Btn sm ghost onClick={() => onStatus('rejected')}>排除</Btn>}
      {it.kind === 'paper' && <Btn sm ghost onClick={onVerify}>核验</Btn>}
      {it.paper_id && it.p_status !== 'read' && <Btn sm primary onClick={onRead}>精读</Btn>}
    </div>
  </div>;
}
function Audit({ a, o }) {
  if (!a) return null; const multi = a.total ? Math.round(100 * a.multiSource / a.total) : 0;
  return <div className="grid g2">
    <Card title="召回来源覆盖"><KV2 items={[['条目总数', fmt.n(a.total)], ['多源命中', `${fmt.n(a.multiSource)}（${multi}%）`], ['仅单源命中', Object.entries(a.singleSource).map(([k, v]) => `${k} ${v}`).join(' · ') || '—']]} /><BarRows data={Object.entries(a.bySource).map(([k, v]) => ({ k, n: v }))} color="var(--accent)" /></Card>
    <Card title="分诊原因分布"><div className="tbl-wrap"><table className="tbl">{Object.entries(a.byReason).map(([k, v]) => <tr key={k}><td><Chip status={k.startsWith('confirmed') ? 'done' : k.startsWith('rejected') ? 'fail' : 'wait'} label={k} /></td><td className="right">{v}</td></tr>)}</table></div></Card>
    <Card title="发现源状态"><div className="tbl-wrap"><table className="tbl"><thead><tr><th>源</th><th>状态</th><th>最近运行</th><th>游标</th></tr></thead><tbody>{a.sources.map(s => <tr key={s.id}><td>{s.name}<div className="muted small">{s.id}</div></td><td><Chip status={s.status === 'ok' ? 'done' : s.status === 'error' ? 'fail' : 'idle'} label={s.status || 'idle'} /></td><td className="small muted">{fmt.ago(s.last_run)}</td><td className="small muted">{s.cursor?.since || '—'} → {s.cursor?.until || '—'}{s.log && <div style={{ color: 'var(--err)' }}>{s.log.slice(0, 80)}</div>}</td></tr>)}</tbody></table></div></Card>
    <Card title={`索引滞后补收（${a.late.length}）`}>{a.late.length ? a.late.map(l => <div key={l.id} className="small" style={{ borderBottom: '1px solid var(--line2)', padding: '5px 0' }}><span className="paper-t" onClick={() => nav('/library/' + l.paper_id)}>{l.title}</span> <span className="muted">{l.event_date} · 发表后补收</span></div>) : <span className="muted small">无</span>}</Card>
    {a.oa && <Card title="OpenAlex 预算"><KV2 items={[['今日请求', a.oa.stats?.calls ?? a.oa.stats?.requests ?? '—'], ['今日花费', a.oa.stats?.cost != null ? '$' + (+a.oa.stats.cost).toFixed(4) : '—']] } /><div className="small muted">无 Key 时共享 $0.10/日；在设置中填入 openalexKey 可提升配额。</div></Card>}
  </div>;
}
const KV2 = ({ items }) => <dl className="kv" style={{ marginBottom: 10 }}>{items.map(([k, v]) => <React.Fragment key={k}><dt>{k}</dt><dd>{v}</dd></React.Fragment>)}</dl>;
function Queue({ o, onGo }) {
  const D = o.digest || {};
  return <div className="grid" style={{ gap: 14 }}>
    <Card title="追踪论文精读队列" extra={<Btn sm onClick={onGo}>查看待精读论文</Btn>}>
      <div className="grid g3">
        <Stat label="已确认未精读" value={fmt.n(o.counts.queue)} tone={o.counts.queue ? 'warn' : undefined} />
        <Stat label="精读中" value={fmt.n(o.counts.reading)} tone="info" />
        <Stat label="已精读" value={fmt.n(o.counts.read)} tone="ok" />
      </div>
      <div className="small muted mt">调度：{o.schedule?.enabled ? `每日 ${o.schedule.time} 扫描（回看 ${o.schedule.lookbackDays} 天）` : '关闭'} · 自动入队精读 <b>{o.schedule?.autoDeepRead === true ? `开启（${o.mode === 'model' ? 'provider 队列' : '交 Agent'} · 并发 ${o.schedule.deepReadConcurrency}）` : '已关闭'}</b> · 当前路由 {o.mode === 'model' ? 'provider 模型（agentOnly=false）' : 'Agent 默认'}</div>
      <div className="err mt" style={{ background: 'var(--info-bg)', color: 'var(--info)' }}>口径：<b>默认 Agent</b>——后台自动任务（每日速读、追踪评审、自动深读、采集后的新论文与事件材料）交给 Agent 队列；<b>外部 provider 只处理手动导入的论文与手动激活的运行/流水线队列</b>（点「精读 / 批量精读 / 手动解读」等触发时走 provider，需有可用模型）。无模型或 Agent 会话租约有效时同样走 Agent；显式设置 <code>tracker.agentOnly=false</code> 可让后台自动任务也走 provider。运行中可在流水线对该运行手动切换通道。自动入队精读默认关闭，需在「调度设置 → 自动深读与队列」打开；每日材料速读在采集完成后立即触发，Agent 模式下生成 digest 待认领任务（按上限限流），模型模式下由 provider 直接写入 briefs 并取消未认领的 digest 任务。</div>
      <div className="row mt" style={{ gap: 24, flexWrap: 'wrap' }}>
        <div className="grid g2" style={{ flex: '1 1 320px' }}>
          <Stat label="集合仓库待精读" value={fmt.n(o.counts.queueHub)} sub="AI 攻克难题条目" tone={o.counts.queueHub ? 'warn' : undefined} />
          <Stat label="集合仓库已精读" value={fmt.n(o.counts.readHub)} sub="主结果优先" tone={o.counts.readHub ? 'ok' : undefined} />
        </div>
        <div className="small muted" style={{ flex: '1 1 280px' }}>如确需恢复自动入队，可在「调度设置 → 自动深读与队列」打开开关（默认关闭）。</div>
      </div>
    </Card>
    <Card title="每日材料速读（briefs）">
      <div className="grid g4">
        <Stat label="已速读" value={fmt.n(D.briefed)} tone="ok" />
        <Stat label="今日已速读" value={fmt.n(D.today)} tone={D.today ? 'ok' : undefined} sub={`每日配额 ${D.dailyBudget || '不限'}`} />
        <Stat label="今日新增待速读" value={fmt.n(D.remainingToday)} tone={D.remainingToday ? 'warn' : undefined} sub={D.running ? '速读进行中…' : '采集完成即消化'} />
        <Stat label="待认领速读任务" value={fmt.n(D.pending)} tone={D.pending ? 'warn' : undefined} sub="Agent 模式（默认）生成，等待 agent-bridge next 领取" />
      </div>
      <div className="small muted mt">每日采集（runScan 完成）即触发消化当日新增论文与事件材料（已确认 tracker 论文 + event-materials），写入 briefs 表（不走 18 节点精读管线）：<b>默认 Agent 模式</b>为未速读材料生成 `digest` 待认领任务（上限 maxDigestPending，按今日新建任务数计配额），由 `node scripts/agent-bridge.mjs next` 领取；显式设为模型模式（<code>tracker.agentOnly=false</code>）时由 provider 逐篇生成速读直接写 briefs、按今日实际写入计配额（0=不限），并取消未认领的 digest 任务，不再堆积队列。</div>
      {D.last && <div className="small muted mt">上次速读：{fmt.ago(D.last.at)} · {D.last.mode === 'model' ? '模型' : 'Agent'} · 产出 {fmt.n(D.last.created)}{D.last.errors?.length ? ` · 失败 ${D.last.errors.length}` : ''}</div>}
    </Card>
  </div>;
}
function ScheduleForm({ s, onSave, onClose, hasToken, autoModel }) {
  const [f, setF] = useState(s || {}); useEffect(() => setF(s || {}), [s]);
  const [autoM, setAutoM] = useState(!!autoModel);
  const [tok, setTok] = useState('');
  const set = (patch) => setF(o => ({ ...o, ...patch }));
  return <div className="grid" style={{ gap: 10 }}>
    <div className="small muted">保存后立即生效。路由规则：<b>默认 Agent 处理</b>（后台自动任务进入待认领队列）；有可用模型时手动导入的论文与手动激活的运行/队列走 provider；无模型或 Agent 会话租约有效时走 Agent；开启下方「模型模式」开关（<code>tracker.agentOnly=false</code>）才让后台自动任务也走 provider。<b>每日采集完成后立即消化当日新增论文与事件材料</b>（默认 Agent 模式生成待认领 digest 任务；模型模式直接写 briefs 并取消未认领任务），运行中可在流水线手动切换通道。</div>
    <details className="setgrp" open>
      <summary>路由模式</summary>
      <div className="grid" style={{ gap: 10 }}>
        <Toggle checked={autoM} onChange={setAutoM} label="后台自动任务也由 provider 执行（模型模式：tracker.agentOnly=false；默认关闭，交给 Agent）" />
        <div className="small muted">关闭（默认）= Agent 处理后台自动任务（速读/评审/自动深读等生成待认领任务）；开启 = 后台自动任务与手动操作一样走 provider。有模型时手动导入的论文与手动激活的精读/精读未读材料始终走 provider。</div>
      </div>
    </details>
    <details className="setgrp" open>
      <summary>基本调度</summary>
      <div className="grid" style={{ gap: 10 }}>
        <Toggle checked={f.enabled !== false} onChange={v => set({ enabled: v })} label="启用每日定时扫描" />
        <div className="grid g3">
          <Field label="执行时间"><Input type="time" value={f.time || '09:00'} onChange={e => set({ time: e.target.value })} /></Field>
          <Field label="回看天数"><Input type="number" value={f.lookbackDays ?? 21} onChange={e => set({ lookbackDays: +e.target.value })} /></Field>
          <Field label="并发精读数"><Input type="number" value={f.deepReadConcurrency ?? 2} onChange={e => set({ deepReadConcurrency: +e.target.value })} /></Field>
        </div>
      </div>
    </details>
    <details className="setgrp">
      <summary>自动深读与队列 <span className="muted">默认关闭：不自动入队，材料由 Agent 处理</span></summary>
      <div className="grid" style={{ gap: 10 }}>
        <Toggle checked={f.autoDeepRead === true} onChange={v => set({ autoDeepRead: v })} label="自动对已确认论文启动精读（默认交 Agent 队列；模型模式下走 provider 队列；默认关闭）" />
        <Field label="自动精读范围" hint="集合仓库 = OpenAI / Anthropic / DeepMind 在 GitHub 集中发布的「AI 攻克开放难题」成果"><Select value={f.deepReadScope || 'hub'} onChange={e => set({ deepReadScope: e.target.value })}><option value="hub">仅集合仓库条目（推荐）</option><option value="all">全部：集合仓库条目排完后再轮机构署名论文</option></Select></Field>
        <div className="grid g3">
          <Field label="在途上限 maxOutstandingRuns"><Input type="number" value={f.maxOutstandingRuns ?? 12} onChange={e => set({ maxOutstandingRuns: +e.target.value })} /></Field>
          <Field label="每轮准入 maxPapersPerRound"><Input type="number" value={f.maxPapersPerRound ?? 4} onChange={e => set({ maxPapersPerRound: +e.target.value })} /></Field>
          <Field label="每日运行配额（0=不限）"><Input type="number" value={f.dailyRunBudget ?? 0} onChange={e => set({ dailyRunBudget: +e.target.value })} /></Field>
        </div>
        <Toggle checked={f.autoDigest !== false} onChange={v => set({ autoDigest: v })} label="自动消化每日采集的新材料与论文（runScan 完成即触发；默认 Agent 模式生成待认领任务，模型模式由 provider 直接写 briefs）" />
        <div className="grid g3">
          <Field label="每轮速读条数 digestPerRound"><Input type="number" value={f.digestPerRound ?? 8} onChange={e => set({ digestPerRound: +e.target.value })} /></Field>
          <Field label="速读待处理上限 maxDigestPending"><Input type="number" value={f.maxDigestPending ?? 24} onChange={e => set({ maxDigestPending: +e.target.value })} /></Field>
          <Field label="每日速读配额（0=不限） dailyDigestBudget"><Input type="number" value={f.dailyDigestBudget ?? 200} onChange={e => set({ dailyDigestBudget: +e.target.value })} /></Field>
        </div>
      </div>
    </details>
    <details className="setgrp">
      <summary>发现源</summary>
      <div className="grid" style={{ gap: 10 }}>
        <Toggle checked={f.hubs !== false} onChange={v => set({ hubs: v })} label="启用集合仓库通道（openai/math · anthropics/formal-math · alphaproof-nexus-results）" />
        <Toggle checked={f.progressFeed !== false} onChange={v => set({ progressFeed: v })} label="启用 arXiv 进展短语源（solved / first proof 等）" />
        <Toggle checked={f.github !== false} onChange={v => set({ github: v })} label="启用 GitHub 组织源" />
        <div className="grid g2"><Field label="花名册核验预算（次/天）"><Input type="number" value={f.verifyBudget ?? 40} onChange={e => set({ verifyBudget: +e.target.value })} /></Field><Field label="进展条目上限"><Input type="number" value={f.progressCap ?? 40} onChange={e => set({ progressCap: +e.target.value })} /></Field></div>
      </div>
    </details>
    <details className="setgrp">
      <summary>GitHub Token</summary>
      <Field label="GitHub Token（可选）" hint={hasToken ? '已配置；留空保持不变' : '未配置'}><Input type="password" autoComplete="off" placeholder={hasToken ? '******' : 'ghp_…（未认证限额 60 次/小时，认证后 5000）'} value={tok} onChange={e => setTok(e.target.value)} /></Field>
      <div className="small muted">Token 只发往 api.github.com，用于提高限额并读取 openai/math 的手稿 PDF。集合仓库条目里所有「已解决」都是仓库自述，不代表已被数学共同体认可。</div>
    </details>
    <div className="row right"><Btn onClick={onClose}>取消</Btn><Btn primary onClick={() => onSave({ ...f, githubToken: tok.trim() }, autoM)}>保存</Btn></div>
  </div>;
}
