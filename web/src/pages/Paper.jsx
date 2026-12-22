// 论文详情：精读解读（板块 + 页码证据跳转）、PDF 阅读器、原文结构、运行历史、关系、追踪信息、编辑与导出
import React, { useEffect, useMemo, useState, lazy, Suspense } from 'react';
import { useFetch, post, put, del, fmt, dl, FIELDS, labName, labColor, originInfo } from '../api.js';
import { nav, useApp } from '../app.jsx';
import { Card, Chip, Btn, Input, Select, Textarea, Modal, Field, Empty, Markdown, Tabs, KV, TierChip } from '../ui.jsx';
// PDF 阅读器（pdfjs）按需加载：首屏主包不再打入 ~1MB 的 pdfjs/worker（R8-P1-09）
const PdfViewer = lazy(() => import('./blocks/PdfViewer.jsx'));
import { MiniFlow } from './blocks/MiniFlow.jsx';

const BLOCKS = ['', '📄 文献基本资料', '🧪 主要研究内容', '🛠 研究方法', '🔢 样本量', '📅 研究时间', '📊 图表解析', '🏆 主要结论', '💡 创新点', '⚠️ 局限性', '🔁 研究可复刻性', '🔑 核心要点总结'];
const FORMATS = [['md', 'Markdown'], ['html', 'HTML'], ['docx', 'Word'], ['pptx', 'PPT'], ['json', 'JSON'], ['ris', 'RIS']];
const numOf = (v) => typeof v === 'number' ? v : typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? +v : v && typeof v === 'object' ? numOf(v.score ?? v.rating ?? v.value) : 0;
const stars = (n) => { const v = Math.max(0, Math.min(5, Math.round(numOf(n) || 0))); return v ? '★'.repeat(v) + '☆'.repeat(5 - v) + ` ${v}/5` : '—'; };

export default function Paper({ id }) {
  const { boot, refreshBoot, toast } = useApp();
  const d = useFetch('/api/papers/' + id, [id]);
  const [tab, setTab] = useState('reading'); const [page, setPage] = useState(1); const [edit, setEdit] = useState(false); const [open, setOpen] = useState({ 11: true, 7: true });
  useEffect(() => { setTab('reading'); }, [id]);
  const p = d.data?.paper; const r = p?.reading;
  const reading = useMemo(() => { try { return typeof r === 'string' ? JSON.parse(r) : r || null; } catch { return null; } }, [r]);
  const jump = (pg) => { setPage(+pg || 1); setTab('pdf'); };
  // 默认 Agent 处理后台任务；手动导入论文与手动激活（开始精读/手动解读）由 provider 执行（有模型时）
  // force: 'model' 强制走外部 provider（手动解读）；'agent' 强制交给 Agent；不传则按新默认路由决定
  const analyze = async (reread, force) => { try { const res = await post(`/api/papers/${id}/analyze`, { reread, force }); refreshBoot(); if (!res.done) nav('/run/' + res.id); else toast('该论文已有完成的精读'); } catch (e) { toast(e.message, 'err'); } };
  const remove = async () => { if (!confirm('确认删除该论文及其精读结果？')) return; try { await del('/api/papers/' + id); refreshBoot(); toast('已删除'); nav('/library'); } catch (e) { toast(e.message, 'err'); } };
  // 多源元数据补全（R4-2）：按 DOI/标题查 Crossref / Semantic Scholar / PubMed / DBLP / OpenReview，只补空白字段
  const enrich = async () => { try { const r = await post('/api/papers/' + id + '/enrich', {}); toast(r.filled?.length ? `已从 ${r.sourceLabel || r.source} 补全：${r.filled.join('、')}` : `元数据已完整（来源 ${r.sourceLabel || r.source}）`); d.refresh(); } catch (e) { toast(e.message, 'err'); } };
  if (!p) return <div className="muted">加载中…</div>;
  const doc = d.data.doc; const blocks = reading?.blocks || {}; const activeRun = d.data.runs.find(x => ['queued', 'running', 'waiting_agent'].includes(x.status));
  const b8 = blocks.block08?.data || {}, b10 = blocks.block10?.data || {}, b11 = blocks.block11?.data || {};
  const tabs = [['reading', '精读解读', reading ? 11 : null], ['pdf', 'PDF 阅读', p.has_pdf ? null : 0], ['structure', '原文结构', doc?.sections?.length], ['runs', '运行历史', d.data.runs.length], ['relations', '关系', d.data.related?.length], ...(d.data.tracker ? [['tracker', '追踪信息']] : [])];
  return <>
    <div className="page-h">
      <div style={{ minWidth: 0, flex: 1 }}>
        <div className="small muted" style={{ cursor: 'pointer' }} onClick={() => nav('/library')}>‹ 返回论文库</div>
        <h1>{p.title_zh && p.title_zh.length < (p.title || '').length ? p.title_zh : p.title}</h1>
        {p.title_zh && p.title_zh.length < (p.title || '').length && <div className="muted">{p.title}</div>}
        <div className="row mt small"><Chip status={p.status} /><span>{originInfo(p).label}</span><span className="muted">默认 {originInfo(p).route}</span>{p.lab && <span style={{ color: labColor(p.lab) }}>● {labName(p.lab)}</span>}{p.field && <span>{FIELDS[p.field] || p.field}{p.subfield ? '' : ''}</span>}{p.year && <span>{p.year}</span>}{p.venue && <span>{p.venue}</span>}{p.research_type && <span>类型：{p.research_type}</span>}{p.tracker_status && <span className="muted">分诊：{p.tracker_status}</span>}
          {p.doi && <a href={'https://doi.org/' + p.doi} target="_blank" rel="noreferrer">DOI</a>}{p.arxiv_id && <a href={'https://arxiv.org/abs/' + p.arxiv_id} target="_blank" rel="noreferrer">arXiv:{p.arxiv_id}</a>}
          {p.has_pdf && <Btn sm ghost onClick={() => dl(`/api/papers/${id}/pdf`)}>PDF</Btn>}{p.has_tex && <Btn sm ghost onClick={() => dl(`/api/papers/${id}/tex`)}>TeX 源码</Btn>}</div>
        {p.authors?.length > 0 && <div className="small muted mt">✍ {p.authors.slice(0, 12).join('、')}{p.authors.length > 12 ? ` 等 ${p.authors.length} 人` : ''}</div>}
      </div>
      <div className="actions">
        <Btn primary onClick={() => analyze(!!reading)}>{reading ? '重新精读' : activeRun ? '精读中…' : '开始精读'}</Btn>
        {/* 手动导入论文与点「开始精读」的手动激活在有模型时默认走 provider；「交给 Agent」可强制改派 Agent */}
        <Btn onClick={() => analyze(true, 'model')} title="强制由外部 provider 直接解读（不进 Agent 等待队列）">手动解读</Btn>
        <Btn ghost onClick={() => analyze(true, 'agent')} title="强制交给 Agent 解读">交给 Agent</Btn>
        {reading && <Select onChange={e => e.target.value && dl(`/api/papers/${id}/export?format=${e.target.value}`)} defaultValue=""><option value="">导出…</option>{FORMATS.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>}
        <Btn onClick={enrich} title="按 DOI/标题从 Crossref / Semantic Scholar / PubMed / DBLP / OpenReview 补全空白元数据">补全元数据</Btn>
        <Btn onClick={() => setEdit(true)}>编辑</Btn>
        <Btn ghost onClick={remove}>删除</Btn>
      </div>
    </div>
    {activeRun && <div className="card" style={{ padding: '10px 14px', marginBottom: 14 }}><div className="row between"><span className="row"><Chip status={activeRun.status} /><b>{activeRun.paper?.title}</b><span className="muted small">运行 {activeRun.id} · 进度 {Math.round(activeRun.progress * 100)}%{activeRun.current ? ` · 当前 ${activeRun.current}` : ''}</span></span><span className="row"><MiniFlow nodes={activeRun.nodes} /><Btn sm onClick={() => nav('/run/' + activeRun.id)}>打开工作流</Btn></span></div></div>}
    <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) 330px', alignItems: 'start' }}>
      <div style={{ minWidth: 0 }}>
        <Tabs value={tab} onChange={setTab} tabs={tabs} />
        {tab === 'reading' && (reading ? <div className="grid" style={{ gridTemplateColumns: '56px minmax(0, 1fr)', gap: 12, alignItems: 'start' }}>
          <div className="sidecard" style={{ position: 'sticky', top: 16, display: 'flex', flexDirection: 'column', gap: 4 }}>{Object.keys(blocks).sort().map(k => <button key={k} className={'facet' + (open[+k.slice(5)] ? ' active' : '')} style={{ justifyContent: 'center', padding: '6px 4px' }} title={BLOCKS[+k.slice(5)]} onClick={() => { setOpen(o => ({ ...o, [+k.slice(5)]: !o[+k.slice(5)] })); setTimeout(() => document.getElementById('blk-' + k.slice(5))?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 30); }}>{k.slice(5)}</button>)}</div>
          <div style={{ minWidth: 0 }}>
            {(reading.generic) && <div className="block-card">
              <div className="block-h"><span className="facet" style={{ padding: '2px 7px', background: 'var(--accent2)', color: 'var(--accent)', fontWeight: 700 }}>§</span><b>通用技能产出</b><span className="muted small">{reading.generic.split('\n## ').length - 1} 节</span></div>
              <div className="block-b"><Markdown src={reading.generic || ''} onPage={jump} /></div>
            </div>}
            {Object.keys(blocks).sort().map(k => {
              const n = +k.slice(5); const b = blocks[k]; const isOn = open[n] !== false;
              return <div key={k} id={'blk-' + n} className="block-card">
                <div className="block-h" onClick={() => setOpen(o => ({ ...o, [n]: !isOn }))}>
                  <span className="facet" style={{ padding: '2px 7px', background: 'var(--accent2)', color: 'var(--accent)', fontWeight: 700 }}>{n}</span>
                  <b>{BLOCKS[n]}</b>
                  {b.model && b.model !== 'agent' ? <span className="mono muted small" title={b.model}>{b.model.split('/').pop().slice(0, 28)}</span> : <TierChip tier="agent" />}
                  {b.pages?.length > 0 && <span className="muted small">{[...new Set(b.pages || [])].sort((a, c) => a - c).slice(0, 10).join('、')}{(b.pages || []).length > 10 ? '…' : ''}</span>}
                  {b.regenerated && <span className="pill" style={{ color: 'var(--warn)' }}>QA 重生成</span>}
                  <span className="muted small">{fmt.n(Math.round((b.markdown || '').length / 2.2))} tok</span>
                </div>
                {isOn && <div className="block-b"><Markdown src={b.markdown || ''} onPage={jump} />{b.data?.missing?.length > 0 && <div className="small muted mt">⚠ 信息缺失：{b.data.missing.join('；')}</div>}</div>}
              </div>;
            })}
            {reading.qa && <div className="block-card"><div className="block-h"><b>QA 质检</b><Chip status={reading.qa.passed ? 'done' : 'failed'} label={reading.qa.passed ? '通过' : '待改进'} /><span className="muted small">得分 {reading.qa.score}</span></div><div className="block-b"><div className="row">{(reading.qa.checks || []).map(c => <div key={c.name} className={`check ${c.pass ? 'ok' : 'bad'}`} title={c.detail}><b>{c.name}</b><span className="muted">{c.detail.slice(0, 70)}</span></div>)}</div>{reading.qa.critic?.issues?.length ? <div className="mt small">{reading.qa.critic.issues.map((i, k) => <div key={k}>• <b>{i.block}</b> [{i.severity}] {i.detail}</div>)}</div> : null}</div></div>}
          </div>
        </div> : <Card><Empty icon="📖">尚未精读{activeRun ? '，工作流进行中' : ''}。点右上角「开始精读」。</Empty></Card>)}
        {tab === 'pdf' && (p.has_pdf ? <Suspense fallback={<div className="muted">加载 PDF 阅读器…</div>}><PdfViewer url={`/api/papers/${id}/pdf`} page={page} /></Suspense> : <Empty icon="📄">没有 PDF 文件</Empty>)}
        {tab === 'structure' && (doc ? <div className="split"><Card title={`章节（${doc.sections.length}）`}><div className="tbl-wrap"><table className="tbl">{doc.sections.map(s => <tr key={s.id}><td className="mono muted">{s.id}</td><td className="paper-t" onClick={() => jump(s.page)}>{s.title}</td><td className="muted">{s.kind}</td><td className="muted small">p.{s.page || '?'}</td></tr>)}</table></div><div className="small muted mt">来源 {doc.source} · {doc.stats.pages} 页 · {fmt.n(doc.stats.tokens)} tokens</div></Card><Card title={`图表（${doc.figures.length}）`}>{doc.figures.map(f => <div key={f.id} style={{ borderBottom: '1px solid var(--line2)', padding: '6px 0' }}><div className="row"><b>{f.id}</b><span className="muted small">{f.sectionTitle} · p.{f.page || '?'}</span></div><div className="small paper-t" onClick={() => jump(f.page)}>{f.caption}</div></div>)}</Card></div> : <Empty icon="🧱">尚未解析文档结构</Empty>)}
        {tab === 'runs' && <div className="tbl-wrap"><table className="tbl"><thead><tr><th>运行</th><th>状态</th><th>进度</th><th>触发</th><th>技能</th><th>模式</th><th>用量</th><th>创建</th></tr></thead><tbody>{d.data.runs.map(x => <tr key={x.id}><td className="paper-t" onClick={() => nav('/run/' + x.id)}><span className="mono">{x.id.slice(-8)}</span></td><td><Chip status={x.status} /></td><td>{Math.round(x.progress * 100)}%</td><td>{x.trigger}</td><td className="muted">{x.skill?.name || x.config?.skill?.name || '—'}</td><td>{x.mode || x.config?.mode || '—'}</td><td className="muted small">入 {fmt.k(x.stats?.in)} / 出 {fmt.k(x.stats?.out)}</td><td className="muted small">{fmt.date(x.created_at)}</td></tr>)}</tbody></table></div>}
        {tab === 'relations' && <div className="split"><Card title={`图谱边（${d.data.edges.length}）`}>{d.data.edges.length ? <div className="tbl-wrap"><table className="tbl">{d.data.edges.map((e, i) => <tr key={i}><td><span className="pill">{e.kind}</span></td><td className="paper-t" onClick={() => nav('/library/' + e.id)}>{e.title}</td><td className="muted small">{e.dir === 'out' ? '→' : '←'} {e.weight}</td></tr>)}</table></div> : <div className="muted small">暂无图谱边（需要库内多篇论文）</div>}</Card><Card title={`相关论文（${d.data.related.length}）`}>{d.data.related.map(x => <div key={x.id} className="paper-row" style={{ padding: '8px 0' }}><div><div className="paper-t" onClick={() => nav('/library/' + x.id)}>{x.title}</div><div className="paper-m">{x.lab && <span style={{ color: labColor(x.lab) }}>{labName(x.lab)}</span>}<span>{x.year}</span><span className="muted">{x.kind}</span></div>{x.one_line && <div className="small mt">💡 {x.one_line}</div>}</div><Chip status={x.source === 'tracker' ? 'done' : 'idle'} label={x.source === 'tracker' ? '追踪' : '手动'} /></div>)}</Card></div>}
        {tab === 'tracker' && d.data.tracker && (p.meta?.hub ? <Card title="集合仓库条目（仓库自述）"><div className="err" style={{ background: 'var(--info-bg)', color: 'var(--info)' }}>本条目来自实验室在 GitHub 集中发布的「AI 攻克开放难题」仓库。「已解决」等结论是仓库自述，不代表已被数学共同体认可。</div><KV items={[['仓库', <a href={`https://github.com/${d.data.tracker.payload.repo}`} target="_blank" rel="noreferrer">{d.data.tracker.payload.repo}</a>], ['贡献方式', d.data.tracker.payload.originLabel], ['验证状态', d.data.tracker.payload.verification === 'lean' ? '有 Lean 机器检验' : '未形式化（可能有误）'], ['结果族', d.data.tracker.payload.family?.num != null ? `#${d.data.tracker.payload.family.num} ${d.data.tracker.payload.family.title || ''}` : null], ['归属声明', (d.data.tracker.payload.attribution || []).join('；')], ['原文', d.data.tracker.payload.url ? <a href={d.data.tracker.payload.url} target="_blank" rel="noreferrer">GitHub</a> : null], ['原问题', d.data.tracker.payload.statementUrl ? <a href={d.data.tracker.payload.statementUrl} target="_blank" rel="noreferrer">{d.data.tracker.payload.statementUrl}</a> : null]]} />{d.data.tracker.payload.statement && <div className="small mt" style={{ color: 'var(--tx2)' }}>{d.data.tracker.payload.statement}</div>}</Card> : <Card title="追踪条目"><KV items={[['状态', d.data.tracker.status], ['实验室', d.data.tracker.lab], ['领域', d.data.tracker.field], ['突破等级', d.data.tracker.breakthrough_level], ['是否已解决', d.data.tracker.is_solved], ['事件日期', d.data.tracker.event_date], ['分诊原因', d.data.tracker.reason], ['来源', (d.data.tracker.payload.sources || []).join('、')], ['晚到', d.data.tracker.late ? '是' : '否']]} /><pre className="stream mt">{JSON.stringify(d.data.tracker.payload, null, 1).slice(0, 5000)}</pre></Card>)}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, position: 'sticky', top: 16 }}>
        {reading && <Card title="核心卡片"><div className="small"><div><b>一句话：</b>{reading.one_line}</div>{reading.quick && <div className="mt"><b>速览：</b>{reading.quick}</div>}{reading.take_home?.length > 0 && <ul className="mt" style={{ paddingLeft: 18, margin: '6px 0 0' }}>{reading.take_home.slice(0, 4).map((t, i) => <li key={i} style={{ marginBottom: 4 }}>{typeof t === 'string' ? t : t.text || t.point || JSON.stringify(t)}</li>)}</ul>}</div></Card>}
        {reading && <Card title="评分"><div className="small"><div>重要性 {stars(reading.importance)}</div><div className="mt">创新性 {stars(numOf(b8.rating))}{typeof b8.rating === 'object' && b8.rating && !Array.isArray(b8.rating) && b8.rating.reason ? <div className="muted">{String(b8.rating.reason).slice(0, 160)}</div> : null}</div>
          <div className="mt"><b>可复刻性：</b>{b10.overall || '—'}</div>
          <div className="row mt" style={{ gap: 4 }}>{(b10.dimensions || []).map((x, i) => <span key={i} className="pill">{typeof x === 'string' ? x : <>{x.name || x.dimension} {stars(numOf(x.score ?? x.rating))}</>}</span>)}</div>
          {b10.dimensions?.some(x => typeof x === 'object' && x.note) && <details className="mt"><summary className="muted">维度说明</summary>{b10.dimensions.filter(x => typeof x === 'object' && x.note).map((x, i) => <div key={i} className="mt"><b>{x.name}</b>：{x.note}</div>)}</details>}
          {b10.red_flags?.length > 0 && <div className="mt" style={{ color: 'var(--err)' }}><b>🚩 复刻红旗</b>{b10.red_flags.map((x, i) => <div key={i}>• {typeof x === 'string' ? x : x.issue || x.desc || x.text || JSON.stringify(x)}</div>)}</div>}</div></Card>}
        <Card title="标签与分类" extra={<Btn sm ghost onClick={() => setEdit(true)}>编辑</Btn>}>
          <div className="row">{p.tags.map(t => <span key={t} className="pill">{t}</span>)}</div>
          <div className="row mt">{(p.collections || []).map(cid => <span key={cid} className="pill" style={{ color: (boot.collections.find(c => c.id === cid) || {}).color }}>{(boot.collections.find(c => c.id === cid) || {}).icon} {(boot.collections.find(c => c.id === cid) || {}).name || cid}</span>)}</div>
          {p.rating ? <div className="mt small">我的评分 {'★'.repeat(p.rating)}</div> : null}
          {p.notes && <div className="small muted mt">备注：{p.notes}</div>}
        </Card>
        {b11.insights?.length > 0 && <Card title="研究启示"><ol className="small" style={{ paddingLeft: 18, margin: 0 }}>{b11.insights.map((x, i) => <li key={i} style={{ marginBottom: 4 }}>{typeof x === 'string' ? x : x.insight || x.text || JSON.stringify(x)}</li>)}</ol></Card>}
        {b10.quotes?.length > 0 && <Card title="金句">{b10.quotes.map((q, i) => <div key={i} style={{ borderBottom: '1px solid var(--line2)', padding: '6px 0' }}><div className="small" onClick={() => jump(q.page)} style={{ cursor: 'pointer' }}>“{q.en}” <span className="muted">(p.{q.page})</span></div><div className="small muted">{q.zh}</div></div>)}</Card>}
        <Card title="摘要" pad={false}><div style={{ padding: '12px 16px' }} className="small">{p.abstract || <span className="muted">无摘要</span>}</div></Card>
        <Card title="元数据"><KV items={[['导入', fmt.date(p.created_at)], ['更新', fmt.ago(p.updated_at)], ['页数', p.pages], ['来源类型', p.import_type], ['ID', <span className="mono">{p.id}</span>]]} /></Card>
      </div>
    </div>
    <EditModal open={edit} onClose={() => setEdit(false)} p={p} onSaved={() => { d.refresh(); setEdit(false); }} />
  </>;
}

function EditModal({ open, onClose, p, onSaved }) {
  const { boot, toast } = useApp();
  const [f, setF] = useState(p); useEffect(() => setF({ ...p, tagsText: (p.tags || []).join('、'), notes: p.notes || '' }), [p]);
  const save = async () => { try { const body = { title_zh: f.title_zh, tags: f.tagsText.split(/[、,，;]/).map(s => s.trim()).filter(Boolean), rating: f.rating || null, notes: f.notes, collections: f.collections, lab: f.lab || null, field: f.field || null, status: f.status }; for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k]; await put('/api/papers/' + p.id, body); toast('已保存'); onSaved(); } catch (e) { toast(e.message, 'err'); } };
  return <Modal open={open} onClose={onClose} title="编辑论文元数据" width={640}>
    <Field label="中文标题"><Input value={f.title_zh || ''} onChange={e => setF({ ...f, title_zh: e.target.value })} /></Field>
    <div className="grid g2">
      <Field label="领域"><Select value={f.field || ''} onChange={e => setF({ ...f, field: e.target.value })}><option value="">—</option>{Object.entries(FIELDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select></Field>
      {/* 实验室必须存 id：原来用 datalist 存展示名（OpenAI / Anthropic），与追踪器写入的 id 并存导致图谱分类裂成多份 */}
      <Field label="实验室 / 来源机构"><Select value={f.lab || ''} onChange={e => setF({ ...f, lab: e.target.value })}><option value="">—</option>{(boot.labs || []).map(l => <option key={l.id} value={l.id}>{l.name}</option>)}{f.lab && !(boot.labs || []).some(l => l.id === f.lab) && <option value={f.lab}>{f.lab}（未归类）</option>}</Select></Field>
    </div>
    <Field label="标签（顿号分隔）"><Input value={f.tagsText} onChange={e => setF({ ...f, tagsText: e.target.value })} /></Field>
    <div className="grid g2">
      <Field label="我的评分（1–5）"><Input type="number" min={1} max={5} value={f.rating || ''} onChange={e => setF({ ...f, rating: +e.target.value || null })} /></Field>
      <Field label="状态"><Select value={f.status} onChange={e => setF({ ...f, status: e.target.value })}>{['new', 'queued', 'reading', 'read'].map(s => <option key={s} value={s}>{s}</option>)}</Select></Field>
    </div>
    <Field label="分类"><div className="row">{boot.collections.map(c => <label key={c.id} className="toggle"><input type="checkbox" checked={(f.collections || []).includes(c.id)} onChange={e => setF({ ...f, collections: e.target.checked ? [...(f.collections || []), c.id] : (f.collections || []).filter(x => x !== c.id) })} /><span className="tg" /><span>{c.icon} {c.name}</span></label>)}</div></Field>
    <Field label="备注"><Textarea value={f.notes} onChange={e => setF({ ...f, notes: e.target.value })} /></Field>
    <div className="row right"><Btn onClick={onClose}>取消</Btn><Btn primary onClick={save}>保存</Btn></div>
  </Modal>;
}
