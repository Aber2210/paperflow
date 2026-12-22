// 论文库：检索/筛选/分面、分类管理、导入（链接 / PDF / TeX）、批量操作、列表与表格视图
import React, { useEffect, useMemo, useState } from 'react';
import { useFetch, usePoll, get, post, put, del, qs, fmt, dl, FIELDS, LABS, labName, labColor, ORIGINS, originInfo } from '../api.js';
import { nav, useApp } from '../app.jsx';
import { Card, Chip, Btn, Input, Select, Modal, Field, Empty, Spin, Markdown } from '../ui.jsx';

const rd = (p) => { try { return typeof p.reading === 'string' ? JSON.parse(p.reading) : p.reading || {}; } catch { return {}; } };
// 分面里的 lab 存的是 id，标签用展示名
const LAB_LABELS = Object.fromEntries(Object.entries(LABS).map(([id, l]) => [id, l.name]));
const ORIGIN_LABELS = Object.fromEntries(Object.entries(ORIGINS).map(([id, o]) => [id, o.label]));

export default function Library() {
  const { boot, refreshBoot, toast, openImport, importTick } = useApp();
  const [state, setState] = useState(() => Object.fromEntries(new URLSearchParams(location.hash.split('?')[1] || '')));
  const [page, setPage] = useState(1); const [sel, setSel] = useState([]); const [view, setView] = useState('list');
  const [collOpen, setCollOpen] = useState(false); const [preview, setPreview] = useState(null);
  const q = useMemo(() => qs({ ...state, import: undefined, page, size: 30 }), [state, page]);
  const list = useFetch('/api/papers' + q, [q]);
  // 导入对话框挂在外壳层（跨菜单导航不丢失），导入完成后由外壳广播 importTick 触发列表刷新
  useEffect(() => { if (importTick) list.refresh(); }, [importTick]);
  const collections = usePoll('/api/collections', 12000);
  const set = (patch) => { setPage(1); setSel([]); setState(s => ({ ...s, ...patch })); const u = new URLSearchParams(Object.entries({ ...state, ...patch }).filter(([, v]) => v && v !== 'import')); history.replaceState(null, '', '#/library' + (u.toString() ? '?' + u : '')); };
  const items = list.data?.items || []; const f = list.data?.facets;
  const run = async (fn, ok) => { try { await fn(); list.refresh(); refreshBoot(); toast(ok); } catch (e) { toast(e.message, 'err'); } };
  // 默认 Agent 处理后台任务；手动导入论文与手动激活（点精读/手动解读）由 provider 执行（有模型时）
  // force: 'model' = 手动解读（强制走外部 provider）；'agent' = 强制交给 Agent；不传按新默认路由决定
  const analyze = (p, reread, force) => run(async () => { const r = await post(`/api/papers/${p.id}/analyze`, { reread, force }); toast(r.done ? '已有完成的精读' : `已加入工作流（${r.nodes} 节点）`); if (!r.done) setTimeout(() => nav('/run/' + r.id), 400); }, '');
  const remove = (ids) => { if (!confirm(`确认删除 ${ids.length} 篇论文及其精读结果？（文件与运行记录一并移除）`)) return; run(async () => { for (const id of ids) await del('/api/papers/' + id); setSel([]); }, `已删除 ${ids.length} 篇`); };
  const bulkAnalyze = () => run(async () => { const rs = await Promise.all(sel.map(id => post(`/api/papers/${id}/analyze`, { reread: true }).catch(e => ({ error: e.message })))); toast(`${rs.filter(r => !r.error).length} 篇已加入工作流队列`); }, '');
  // 加入分类：按 id 向服务端取最新论文再合并集合（台账 F-11）。跨页选择时当前页 items 里没有该论文，
  // 旧逻辑 p=undefined 会提交 {collections:[cid]} 覆盖掉原有分类；现在不再依赖当前页数据。
  const addTo = (cid) => run(async () => { for (const id of sel) { const d = await get('/api/papers/' + id); const p = d?.paper || d; await put('/api/papers/' + id, { collections: [...new Set([...(p?.collections || []), cid])] }); } setSel([]); }, '已加入分类');
  const pages = Math.max(1, Math.ceil((list.data?.total || 0) / 30));
  const cols = collections.data || boot.collections || [];

  return <>
    <div className="page-h">
      <div><h1>论文库</h1><p>{fmt.n(list.data?.total)} 篇 · 手动 {f?.source.find(x => x.k === 'manual')?.n || 0} · 追踪 {f?.source.find(x => x.k === 'tracker')?.n || 0} · 分类 {cols.length} 个</p></div>
      <div className="actions">
        <Btn onClick={() => setCollOpen(true)}>管理分类</Btn>
        <Btn primary onClick={openImport}>＋ 导入</Btn>
      </div>
    </div>
    <div className="grid" style={{ gridTemplateColumns: '230px 1fr', alignItems: 'start' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, position: 'sticky', top: 16 }}>
        <div className="sidecard">
          <div className="small muted" style={{ padding: '2px 8px' }}>分类</div>
          <div className="facet" onClick={() => set({ collection: '' })}><span>全部论文</span><b>{list.data?.total ?? '—'}</b></div>
          {cols.map(c => <div key={c.id} className={'facet' + (state.collection === c.id ? ' active' : '')} onClick={() => set({ collection: c.id })}><span>{c.icon} {c.name}{c.kind === 'system' && <span className="muted small"> · 自动</span>}</span><b>{c.n}</b></div>)}
          <div className="facet" onClick={() => setCollOpen(true)}><span className="muted">＋ 新建分类</span></div>
        </div>
        <Facet title="状态" data={f?.status} labels={{ new: '未精读', queued: '排队中', reading: '精读中', read: '已精读' }} k="status" state={state} set={set} />
        <Facet title="来源" data={f?.origin} labels={ORIGIN_LABELS} k="origin" state={state} set={set} />
        <Facet title="领域" data={f?.field} labels={FIELDS} k="field" state={state} set={set} />
        <Facet title="实验室" data={f?.lab} labels={LAB_LABELS} k="lab" state={state} set={set} colorOf={k => labColor(k)} />
        <Facet title="分诊状态" data={f?.tracker_status} labels={{}} k="tracker_status" state={state} set={set} />
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minWidth: 0 }}>
        <div className="row">
          <Input placeholder="搜索标题 / 摘要 / 精读内容…" defaultValue={state.q} style={{ maxWidth: 380 }} onKeyDown={e => e.key === 'Enter' && set({ q: e.target.value })} />
          <Select value={state.sort || 'created'} onChange={e => set({ sort: e.target.value })}><option value="created">最新导入</option><option value="published">发表日期</option><option value="year">年份</option><option value="title">标题</option><option value="importance">重要性</option><option value="rating">我的评分</option><option value="updated">最近更新</option></Select>
          <div className="grow" />
          <div className="row small muted"><span>精读方式：{boot.router?.manualRoute === 'model' ? '后台任务交 Agent · 手动精读走 provider' : 'Agent 接管'}</span></div>
          <div className="btn-group"><Btn sm ghost className={view === 'list' ? 'primary' : ''} onClick={() => setView('list')}>卡片</Btn><Btn sm ghost className={view === 'table' ? 'primary' : ''} onClick={() => setView('table')}>表格</Btn></div>
        </div>
        {sel.length > 0 && <div className="row" style={{ background: 'var(--accent2)', padding: '8px 12px', borderRadius: 10 }}>
          <b>已选 {sel.length} 篇</b>
          <Select onChange={e => e.target.value && addTo(e.target.value)} value=""><option value="">加入分类…</option>{cols.filter(c => c.kind !== 'system').map(c => <option key={c.id} value={c.id}>{c.icon} {c.name}</option>)}</Select>
          <Btn sm onClick={bulkAnalyze}>批量精读</Btn>
          <Btn sm onClick={() => dl('/api/papers/export?format=bibtex&ids=' + sel.join(','))}>BibTeX</Btn><Btn sm onClick={() => dl('/api/papers/export?format=ris&ids=' + sel.join(','))}>RIS</Btn><Btn sm onClick={() => dl('/api/papers/export?format=zotero&ids=' + sel.join(','))}>Zotero</Btn>
          <Btn sm onClick={() => dl('/api/papers/export?format=csv&ids=' + sel.join(','))}>CSV</Btn>
          <Btn sm onClick={() => dl('/api/papers/export?format=json&ids=' + sel.join(','))}>JSON</Btn>
          <Btn sm danger onClick={() => remove(sel)}>删除</Btn>
          <Btn sm ghost onClick={() => setSel([])}>取消选择</Btn>
        </div>}
        <Card pad={false}>
          {list.loading && !list.data ? <div style={{ padding: 30 }}><Spin>加载中…</Spin></div> : items.length === 0 ? <Empty icon="📚">没有论文。点右上角「导入」添加 arXiv 链接、PDF 或 TeX 源码。{state.q && <div className="mt"><Btn sm ghost onClick={() => set({ q: '' })}>清除搜索</Btn></div>}</Empty> : view === 'list' ? items.map(p => <PaperRow key={p.id} p={p} sel={sel.includes(p.id)} onSel={() => setSel(s => s.includes(p.id) ? s.filter(x => x !== p.id) : [...s, p.id])} onAnalyze={() => analyze(p, false)} onManual={() => analyze(p, true, 'model')} onDelete={() => remove([p.id])} onPreview={() => setPreview(p)} cols={cols} />) :
            <div className="tbl-wrap"><table className="tbl"><thead><tr><th /><th>标题</th><th>年份</th><th>来源</th><th>实验室</th><th>领域</th><th>状态</th><th>重要性</th><th>标签</th><th>操作</th></tr></thead><tbody>
              {items.map(p => { const r = rd(p); return <tr key={p.id} className={sel.includes(p.id) ? 'sel' : ''}><td><input type="checkbox" checked={sel.includes(p.id)} onChange={() => setSel(s => s.includes(p.id) ? s.filter(x => x !== p.id) : [...s, p.id])} /></td><td><span className="paper-t" onClick={() => nav('/library/' + p.id)}>{p.title_zh && p.title_zh.length < (p.title || '').length ? p.title_zh : p.title}</span>{p.title_zh && <div className="muted small">{p.title}</div>}</td><td>{p.year || '—'}</td><td><Chip status={originInfo(p).tone} label={originInfo(p).short} /></td><td>{p.lab && <span style={{ color: labColor(p.lab) }}>{labName(p.lab)}</span>}</td><td>{FIELDS[p.field] || p.field || '—'}</td><td><Chip status={p.status} /></td><td>{r.importance ? '★'.repeat(r.importance) : '—'}</td><td>{p.tags.slice(0, 3).map(t => <span key={t} className="pill" style={{ marginRight: 3 }}>{t}</span>)}</td><td className="nowrap"><Btn sm onClick={() => nav('/library/' + p.id)}>打开</Btn>{p.status !== 'read' && <Btn sm primary className="mt" onClick={() => analyze(p, false)}>精读</Btn>}<Btn sm className="mt" onClick={() => analyze(p, true, 'model')} title="手动解读：强制由外部 provider 直接解读">手动解读</Btn></td></tr>; })}
            </tbody></table></div>}
          {pages > 1 && <div className="row between" style={{ padding: '10px 14px' }}><Btn sm disabled={page <= 1} onClick={() => { setSel([]); setPage(p => p - 1); }}>上一页</Btn><span className="muted">第 {page} / {pages} 页</span><Btn sm disabled={page >= pages} onClick={() => { setSel([]); setPage(p => p + 1); }}>下一页</Btn></div>}
        </Card>
      </div>
    </div>
    <CollectionsModal open={collOpen} onClose={() => setCollOpen(false)} cols={cols} onDone={() => collections.refresh()} />
    <Modal open={!!preview} onClose={() => setPreview(null)} title={preview?.title} width={760}>{preview && <Preview p={preview} />}</Modal>
  </>;
}

function Preview({ p }) { const d = useFetch('/api/papers/' + p.id); const r = d.data?.paper?.reading; return r ? <Markdown src={r.markdown || ''} /> : <div className="muted">{p.abstract || '（无摘要）'}</div>; }

function Facet({ title, data, labels, k, state, set, colorOf }) {
  if (!data?.length) return null;
  return <div className="sidecard"><div className="small muted" style={{ padding: '2px 8px' }}>{title}</div>{data.map(x => <div key={x.k} className={'facet' + (state[k] === x.k ? ' active' : '')} onClick={() => set({ [k]: state[k] === x.k ? '' : x.k })}><span>{colorOf && <span className="dot" style={{ background: colorOf(x.k), marginRight: 6 }} />}{labels[x.k] || x.k || '—'}</span><b>{x.n}</b></div>)}</div>;
}
function PaperRow({ p, sel, onSel, onAnalyze, onManual, onDelete, onPreview, cols }) {
  const r = rd(p); const col = cols.find(c => p.collections.includes(c.id));
  return <div className={'paper-row' + (sel ? ' sel' : '')}>
    <div style={{ display: 'flex', gap: 10, alignItems: 'flex-start' }}>
      <input type="checkbox" checked={sel} onChange={onSel} style={{ marginTop: 4 }} />
      <div style={{ minWidth: 0 }}>
        <div className="paper-t" onClick={onPreview}>{p.title_zh && p.title_zh.length < (p.title || '').length ? p.title_zh : p.title}</div>
        {p.title_zh && p.title_zh.length < (p.title || '').length && <div className="muted small">{p.title}</div>}
        <div className="paper-m">
          <Chip status={p.status} />
          <span>{originInfo(p).label}{p.tracker_status ? ` · ${p.tracker_status}` : ''}</span>
          {p.lab && <span style={{ color: labColor(p.lab) }}>● {labName(p.lab)}</span>}
          {p.year && <span>{p.year}</span>}{p.venue && <span>{p.venue}</span>}
          {p.field && <span>{FIELDS[p.field] || p.field}</span>}
          {r.importance ? <span>{'★'.repeat(r.importance)}</span> : null}
          {col && <span style={{ color: col.color || 'var(--tx3)' }}>{col.icon} {col.name}</span>}
          {p.has_pdf && <span>PDF</span>}{p.has_tex && <span>TeX</span>}
          {p.tags.slice(0, 4).map(t => <span key={t} className="pill">{t}</span>)}
          {p.authors?.[0] && <span className="muted">{p.authors.slice(0, 3).join('、')}{p.authors.length > 3 ? ' 等' : ''}</span>}
        </div>
        {r.one_line && <div className="small mt" style={{ color: 'var(--tx2)' }}>💡 {r.one_line}</div>}
      </div>
    </div>
    <div className="row nowrap" onClick={e => e.stopPropagation()}>
      <Btn sm onClick={() => nav('/library/' + p.id)}>打开</Btn>
      <Btn sm primary onClick={onAnalyze} disabled={['queued', 'reading'].includes(p.status)}>{p.status === 'read' ? '重新精读' : '精读'}</Btn>
      {/* 手动解读：强制走外部 provider 直连，不进 Agent 等待队列 */}
      <Btn sm onClick={onManual} title="手动解读：强制由外部 provider 直接解读">手动解读</Btn>
      {p.status === 'read' && <Btn sm onClick={() => dl(`/api/papers/${p.id}/export?format=md`)}>导出</Btn>}
      <Btn sm ghost onClick={onDelete}>删除</Btn>
    </div>
  </div>;
}

function CollectionsModal({ open, onClose, cols, onDone }) {
  const { toast } = useApp();
  const [form, setForm] = useState({ name: '', icon: '📁', color: '#6366f1', description: '' }); const [edit, setEdit] = useState(null);
  const save = async () => { try { if (edit) await put('/api/collections/' + edit.id, form); else await post('/api/collections', form); setForm({ name: '', icon: '📁', color: '#6366f1', description: '' }); setEdit(null); onDone(); } catch (e) { toast(e.message, 'err'); } };
  const remove = async (c) => { if (!confirm(`删除分类「${c.name}」？论文不会被删除。`)) return; try { await del('/api/collections/' + c.id); onDone(); } catch (e) { toast(e.message, 'err'); } };
  return <Modal open={open} onClose={onClose} title="分类管理" width={600}>
    <div className="tbl-wrap"><table className="tbl"><thead><tr><th>分类</th><th>论文</th><th>类型</th><th>描述</th><th /></tr></thead><tbody>
      {cols.map(c => <tr key={c.id}><td><span style={{ color: c.color }}>{c.icon}</span> {c.name}{edit === c.id && ' ✎'}</td><td>{c.n}</td><td>{c.kind === 'system' ? '系统' : '手动'}</td><td className="muted small">{c.description}</td><td className="nowrap"><Btn sm ghost onClick={() => { setEdit(c); setForm({ name: c.name, icon: c.icon || '📁', color: c.color || '#6366f1', description: c.description || '' }); }}>编辑</Btn>{c.kind !== 'system' && <Btn sm ghost onClick={() => remove(c)}>删除</Btn>}</td></tr>)}
    </tbody></table></div>
    <div className="grid g2" style={{ marginTop: 10 }}>
      <Field label="名称"><Input value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} /></Field>
      <Field label="图标 / 颜色"><div className="row"><Input value={form.icon} style={{ width: 70 }} onChange={e => setForm({ ...form, icon: e.target.value })} /><input type="color" value={form.color} onChange={e => setForm({ ...form, color: e.target.value })} style={{ width: 44, height: 34, border: '1px solid var(--line)', borderRadius: 8, background: 'var(--card)' }} /></div></Field>
    </div>
    <Field label="描述"><Input value={form.description} onChange={e => setForm({ ...form, description: e.target.value })} /></Field>
    <div className="row right"><Btn ghost onClick={onClose}>关闭</Btn><Btn primary disabled={!form.name} onClick={save}>{edit ? '保存修改' : '新建分类'}</Btn></div>
  </Modal>;
}
