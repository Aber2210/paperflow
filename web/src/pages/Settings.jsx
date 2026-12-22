// 设置：模型路由 / 提示词 / 技能 / 研究背景 / 流水线 / 追踪源 / Agent 接管 / 数据备份
import React, { useEffect, useRef, useState } from 'react';
import { usePoll, get, post, put, del, fmt, dl, copy, downloadText } from '../api.js';
import { useApp } from '../app.jsx';
import { Card, Btn, Input, Select, Textarea, Modal, Field, Toggle, Tabs, Empty, Err, KV, TierChip, Spin, Chip } from '../ui.jsx';

const TABS = [['models', '模型路由'], ['prompts', '提示词'], ['skills', '技能'], ['profile', '研究背景'], ['pipeline', '流水线'], ['cost', '成本预算'], ['tracker', '追踪源'], ['agent', 'Agent 接管'], ['math', '展示同步'], ['data', '数据与备份']];

export default function Settings({ tab: initial }) {
  const [tab, setTab] = useState(initial && TABS.some(t => t[0] === initial) ? initial : 'models');
  useEffect(() => { if (initial && TABS.some(t => t[0] === initial)) setTab(initial); }, [initial]);
  return <>
    <div className="page-h"><div><h1>设置</h1><p>多 Provider / 多协议、自动获取模型、高低档调度、提示词与技能管理、研究背景、追踪源、Agent 接管</p></div></div>
    <Tabs value={tab} onChange={setTab} tabs={TABS} />
    {tab === 'models' && <Models />}
    {tab === 'prompts' && <Prompts />}
    {tab === 'skills' && <Skills />}
    {tab === 'profile' && <Profile />}
    {tab === 'pipeline' && <Pipeline />}
    {tab === 'cost' && <Cost />}
    {tab === 'tracker' && <TrackerCfg />}
    {tab === 'agent' && <AgentPanel />}
    {tab === 'math' && <MathUniverse />}
    {tab === 'data' && <Data />}
  </>;
}

function Models() {
  const { boot, refreshBoot, toast } = useApp();
  const ps = usePoll('/api/providers', 12000); const models = usePoll('/api/models', 12000);
  const [edit, setEdit] = useState(null); const [test, setTest] = useState({});
  const [add, setAdd] = useState(null);
  // 折叠状态：默认展开（首次进入就能看到模型表），点 ▾ 可逐个收起，状态在本次会话内保留
  const [folded, setFolded] = useState({});
  // 保存去重：同一帧内的两次点击（快速双击）也会被挡住，避免重复创建 provider
  const savingRef = useRef(false);
  const act = async (fn, ok) => { try { const r = await fn(); ps.refresh(); models.refresh(); refreshBoot(); ok && toast(typeof ok === 'function' ? ok(r) : ok); return r; } catch (e) { toast(e.message, 'err'); } };
  const list = ps.data || []; const chain = models.data || {};
  const testP = async (p, model) => { setTest(t => ({ ...t, [p.id]: { busy: true } })); const r = await post(`/api/providers/${p.id}/test`, { model }); setTest(t => ({ ...t, [p.id]: r })); };
  return <div className="grid" style={{ gap: 14 }}>
    <div className="grid g3">
      <Card title="降级链 · 高档（板块生成）"><Chain list={chain.chainHigh} /></Card>
      <Card title="降级链 · 低档（映射 / 评审 / 关系）"><Chain list={chain.chainLow} /></Card>
      <Card title="路由状态"><KV items={[['模式', boot.router?.mode === 'model' ? 'Provider（全部走模型）' : 'Agent（默认）'], ['手动导入/手动激活', boot.router?.manualRoute === 'model' ? 'provider 直连' : 'Agent'], ['Agent 会话租约', boot.router?.presence?.active ? '有效至 ' + new Date(boot.router.presence.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '空闲'], ['Provider', `${boot.router?.enabledProviders ?? 0} 启用 / ${boot.router?.providers ?? 0} 配置`], ['模型', `高 ${boot.router?.high ?? 0} · 中 ${boot.router?.medium ?? 0} · 低 ${boot.router?.low ?? 0}`]]} /><div className="small muted mt">高档节点（11 个板块）沿「高→中→低」降级；低档节点沿「低→中→高」。按模型上下文窗口自动编译输入；全链失败则生成 Agent 任务。默认 Agent 处理后台任务；有模型时手动导入论文与手动激活（精读/手动解读）走 provider。</div></Card>
    </div>
    <div className="row"><Btn primary onClick={() => setEdit({ name: '', protocol: 'openai', base_url: '', api_key: '', enabled: true })}>＋ 添加 Provider</Btn><span className="muted small">支持 {boot.protocols?.length} 种协议：{boot.protocols?.map(p => p.name).join('、')}</span></div>
    {list.length === 0 && <Card><Empty icon="🔌">尚未配置 Provider。添加后点击「获取模型」自动拉取模型列表并自动分档；未配置时所有 LLM 节点由 Agent 接管。</Empty></Card>}
    {list.map(p => <Card key={p.id} pad={false} title={<span className="row"><Btn sm ghost style={{ minWidth: 24, fontFamily: 'var(--mono)' }} onClick={() => setFolded(f => ({ ...f, [p.id]: !f[p.id] }))} title={folded[p.id] ? '展开模型列表' : '收起模型列表'}>{folded[p.id] ? '▶' : '▼'}</Btn><span className={`dot ${p.enabled ? 'done' : 'idle'}`} />{p.name}<span className="muted small mono">{p.protocol}</span><span className="pill">{p.models.filter(m => m.enabled).length}/{p.models.length} 模型</span>{p.has_key ? <span className="pill">已配 Key</span> : <span className="pill" style={{ color: 'var(--warn)' }}>无 Key</span>}</span>}
      extra={<div className="row"><Btn sm onClick={() => testP(p)} disabled={test[p.id]?.busy}>{test[p.id]?.busy ? <Spin /> : '测试连通'}</Btn><Btn sm onClick={() => act(() => post(`/api/providers/${p.id}/fetch-models`, {}), r => `获取 ${r.total} 个模型，新增 ${r.added}${r.filled ? `，回填 ${r.filled} 个长度` : ''}`)}>获取模型</Btn><Btn sm onClick={() => setEdit({ ...p, api_key: '' })}>编辑</Btn><Btn sm danger onClick={() => confirm(`删除 Provider「${p.name}」及其模型？`) && act(async () => { await del('/api/providers/' + p.id); await ps.refresh(); }, '已删除')}>删除</Btn></div>}>
      {!folded[p.id] && <div style={{ padding: '10px 16px', display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="small muted mono">{p.base_url || boot.protocols?.find(x => x.id === p.protocol)?.default}</div>
        {test[p.id] && !test[p.id].busy && <div className={'small ' + (test[p.id].ok ? '' : 'log-error')}>{test[p.id].ok ? <span style={{ color: 'var(--ok)' }}>✓ {test[p.id].model} · {fmt.ms(test[p.id].ms)} · 回复「{test[p.id].reply}」</span> : <Err msg={test[p.id].error} />}</div>}
        {p.models.length === 0 ? <div className="muted small">尚无模型，点击「获取模型」</div> : <div className="tbl-wrap"><table className="tbl"><thead><tr><th>模型</th><th>标签</th><th>档位</th><th>生效</th><th>上下文窗口</th><th>最大输出</th><th>启用</th><th /></tr></thead><tbody>
          {p.models.map(m => <tr key={m.id}><td className="mono">{m.id}</td><td><LabelInput value={m.label} onSave={v => act(() => put('/api/models', { providerId: p.id, id: m.id, label: v }))} /></td>
            <td><Select value={m.tier || 'auto'} onChange={e => act(() => put('/api/models', { providerId: p.id, id: m.id, tier: e.target.value }))}>{['auto', 'high', 'medium', 'low'].map(t => <option key={t} value={t}>{t === 'auto' ? `自动（推断为 ${m.effective_tier}）` : t}</option>)}</Select></td>
            <td><TierChip tier={m.effective_tier} /></td>
            <td><Input type="number" defaultValue={m.context_window} style={{ width: 110 }} onBlur={e => act(() => put('/api/models', { providerId: p.id, id: m.id, context_window: +e.target.value }))} /></td>
            <td><Input type="number" defaultValue={m.max_output} style={{ width: 90 }} onBlur={e => act(() => put('/api/models', { providerId: p.id, id: m.id, max_output: +e.target.value }))} /></td>
            <td><Toggle checked={!!m.enabled} onChange={v => act(() => put('/api/models', { providerId: p.id, id: m.id, enabled: v }))} /></td>
            <td><Btn sm ghost onClick={() => act(() => del(`/api/models?providerId=${p.id}&id=${encodeURIComponent(m.id)}`), '已删除')}>✕</Btn></td></tr>)}
        </tbody></table></div>}
        <div className="row"><Btn sm ghost onClick={() => setAdd(p)}>＋ 手动添加模型</Btn></div>
      </div>}
    </Card>)}
    <ProviderModal data={edit} onClose={() => setEdit(null)} onSave={async b => { if (savingRef.current) return; savingRef.current = true; const isNew = !b.id; setEdit(null); /* 先关窗 + 上锁：保存慢时连续点击不会重复创建 */ try { if (isNew) await act(() => post('/api/providers', b), '已添加'); else await act(() => put('/api/providers/' + b.id, b), '已保存'); } finally { savingRef.current = false; } }} protocols={boot.protocols || []} />
    <AddModelModal p={add} onClose={() => setAdd(null)} onSave={async b => { await act(() => put('/api/models', b), '已添加'); setAdd(null); }} />
  </div>;
}
const Chain = ({ list }) => list?.length ? <div className="row">{list.map((m, i) => <span key={m} className="pill">{i + 1}. {m}</span>)}</div> : <div className="small" style={{ color: 'var(--warn)' }}>无可用模型 → Agent 接管</div>;
// 模型标签输入框（台账 F-18）：受控组件，onChange 写入本地状态，失焦且有变化时 PUT /api/models
function LabelInput({ value, onSave }) {
  const [v, setV] = useState(value ?? '');
  useEffect(() => setV(value ?? ''), [value]);
  return <Input value={v} style={{ minWidth: 100, width: 140 }} onChange={e => setV(e.target.value)} onBlur={() => { if (v !== (value ?? '')) onSave(v); }} />;
}

function ProviderModal({ data, onClose, onSave, protocols }) {
  const [b, setB] = useState(data); useEffect(() => setB(data), [data]);
  if (!b) return null;
  return <Modal open={!!data} onClose={onClose} title={b.id ? '编辑 Provider' : '添加 Provider'} width={560}>
    <Field label="名称"><Input value={b.name} onChange={e => setB({ ...b, name: e.target.value })} placeholder="如 OpenAI / DeepSeek / Ollama 本地" /></Field>
    <div className="grid g2">
      <Field label="协议"><Select value={b.protocol} onChange={e => setB({ ...b, protocol: e.target.value })}>{protocols.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</Select></Field>
      <Field label="启用"><Toggle checked={b.enabled !== false} onChange={v => setB({ ...b, enabled: v })} label="启用该 Provider" /></Field>
    </div>
    <Field label="Base URL" hint={protocols.find(p => p.id === b.protocol)?.default}><Input value={b.base_url} onChange={e => setB({ ...b, base_url: e.target.value })} placeholder={protocols.find(p => p.id === b.protocol)?.default} /></Field>
    <div className="small muted">{protocols.find(p => p.id === b.protocol)?.hint}</div>
    <Field label="API Key" hint={b.has_key ? '已保存，留空则保持不变' : '本地模型可留空'}><Input type="password" value={b.api_key || ''} onChange={e => setB({ ...b, api_key: e.target.value })} /></Field>
    <Field label="额外参数（JSON，可选）" hint='如 {"api-version": "2024-02-01"}'><Textarea value={b.extraText ?? (b.extra && Object.keys(b.extra).length ? JSON.stringify(b.extra) : '')} onChange={e => setB({ ...b, extraText: e.target.value })} style={{ minHeight: 60 }} /></Field>
    <div className="row right"><Btn onClick={onClose}>取消</Btn><Btn primary onClick={() => { const out = { ...b }; try { out.extra = b.extraText ? JSON.parse(b.extraText) : {}; } catch { return alert('额外参数不是合法 JSON'); } if (!out.api_key) delete out.api_key; onSave(out); }}>保存</Btn></div>
  </Modal>;
}
function AddModelModal({ p, onClose, onSave }) {
  const [b, setB] = useState({ id: '', label: '', tier: 'auto', context_window: 128000, max_output: 6000 });
  if (!p) return null;
  return <Modal open={!!p} onClose={onClose} title={`为 ${p.name} 添加模型`} width={520}>
    <Field label="模型 ID"><Input value={b.id} onChange={e => setB({ ...b, id: e.target.value })} placeholder="gpt-4o-mini" /></Field>
    <Field label="标签"><Input value={b.label} onChange={e => setB({ ...b, label: e.target.value })} /></Field>
    <div className="grid g3">
      <Field label="档位"><Select value={b.tier} onChange={e => setB({ ...b, tier: e.target.value })}>{['auto', 'high', 'medium', 'low'].map(t => <option key={t} value={t}>{t}</option>)}</Select></Field>
      <Field label="上下文窗口"><Input type="number" value={b.context_window} onChange={e => setB({ ...b, context_window: +e.target.value })} /></Field>
      <Field label="最大输出"><Input type="number" value={b.max_output} onChange={e => setB({ ...b, max_output: +e.target.value })} /></Field>
    </div>
    <div className="row right"><Btn onClick={onClose}>取消</Btn><Btn primary onClick={() => onSave({ ...b, providerId: p.id })}>添加</Btn></div>
  </Modal>;
}

function Prompts() {
  const { boot } = useApp(); const list = boot.prompts || []; const [key, setKey] = useState(list[0]?.key); const [draft, setDraft] = useState(null);
  const p = list.find(x => x.key === key) || list[0]; useEffect(() => { setDraft(p ? { system: p.system, user: p.user } : null); }, [p?.key]);
  if (!p) return <Empty>无提示词</Empty>;
  const save = async () => { try { await put('/api/prompts/' + p.key, draft); alert('已保存'); } catch (e) { alert(e.message); } };
  return <div className="grid" style={{ gridTemplateColumns: '230px 1fr', alignItems: 'start' }}>
    <div className="sidecard">{list.map(x => <div key={x.key} className={'facet' + (x.key === p.key ? ' active' : '')} onClick={() => setKey(x.key)}><span>{x.name || x.key}</span><b className="mono">{x.key}</b></div>)}</div>
    <Card title={`${p.name}（${p.key}）`} extra={<div className="row"><TierChip tier={p.tier} /><span className="muted small">v{p.version}{p.builtin ? ' · 内置' : ''} · 更新 {fmt.ago(p.updated_at)}</span></div>}>
      <div className="grid" style={{ gap: 12 }}>
        <div className="small muted">{p.notes}</div>
        <Field label="系统提示词（System）"><Textarea style={{ minHeight: 260 }} value={draft?.system || ''} onChange={e => setDraft({ ...draft, system: e.target.value })} /></Field>
        <Field label="用户提示词模板（User，{{INPUT}} 为编译后的输入材料）"><Textarea style={{ minHeight: 110 }} value={draft?.user || ''} onChange={e => setDraft({ ...draft, user: e.target.value })} /></Field>
        <div className="row right"><Btn onClick={() => setDraft({ system: p.system, user: p.user })}>重置</Btn><Btn primary onClick={save}>保存</Btn></div>
      </div>
    </Card>
  </div>;
}

function Skills() {
  const { boot, refreshBoot, toast } = useApp(); const list = boot.skills || []; const [open, setOpen] = useState(null); const [imp, setImp] = useState(false); const [body, setBody] = useState('');
  const act = async (fn, ok) => { try { await fn(); refreshBoot(); toast(ok); } catch (e) { toast(e.message, 'err'); } };
  return <div className="grid g23">
    <Card title="技能列表" extra={<Btn primary sm onClick={() => setImp(true)}>导入技能</Btn>}>
      {list.map(s => <div key={s.id} className="paper-row"><div><div className="paper-t" onClick={async () => setOpen(await get('/api/skills/' + s.id))}>{s.name} {s.is_default ? <span className="pill" style={{ color: 'var(--accent)' }}>默认</span> : null}</div>
        <div className="paper-m"><span className="mono">{s.id}</span><span>v{s.version}</span><span>{s.source === 'workbuddy-skill' ? '内置' : s.source}</span><span>{s.enabled ? '启用' : '禁用'}</span><span>{Math.round(s.size / 1024 * 10) / 10} KB</span></div><div className="small muted">{s.description}</div></div>
        <div className="row nowrap">{!s.is_default && <Btn sm onClick={() => act(() => post(`/api/skills/${s.id}/default`), '已设为默认')}>设为默认</Btn>}{s.source !== 'workbuddy-skill' && <Btn sm ghost onClick={() => confirm('删除该技能？') && act(() => del('/api/skills/' + s.id), '已删除')}>删除</Btn>}</div></div>)}
      {list.length === 0 && <Empty icon="🧩">没有技能</Empty>}
    </Card>
    <Card title={open ? `技能拆解 · ${open.name}` : '技能 → 工作流拆解预览'}>
      {open ? <div className="grid" style={{ gap: 10 }}>
        <div className="small muted">{open.description} · v{open.version} · 工作流 {open.workflow?.nodes?.length} 节点 / {new Set(open.workflow?.nodes?.map(n => n.phase)).size} 阶段</div>
        <div className="row">{(open.workflow?.nodes || []).map(n => <span key={n.key} className="pill"><span className="mono muted">P{n.phase}</span> {n.key} · {n.title}{n.tier ? ` [${n.tier}]` : ''}</span>)}</div>
        <div className="small"><b>板块模板（{open.blocks?.length}）</b>{(open.blocks || []).map(b => <div key={b.n} className="small" style={{ padding: '3px 0', borderBottom: '1px solid var(--line2)' }}><b>{b.n}</b>. {b.title}{b.en ? ` (${b.en})` : ''} · {b.pages}{b.personal ? ' · 个性化' : ''}</div>)}</div>
        <div className="row"><Btn onClick={() => downloadText(open.id + '.md', open.body || '')}>下载技能原文</Btn><Toggle checked={!!open.enabled} onChange={v => act(() => put('/api/skills/' + open.id, { enabled: v }), '已更新')} label="启用" /></div>
        <details><summary className="small muted">技能 Markdown 原文</summary><Textarea style={{ minHeight: 300 }} value={open.body} onChange={e => setOpen({ ...open, body: e.target.value })} /><div className="row right mt"><Btn primary onClick={() => act(() => put('/api/skills/' + open.id, { body: open.body }), '已保存并重新拆解工作流')}>保存并重新拆解</Btn></div></details>
      </div> : <Empty icon="🧩">点击左侧技能查看自动拆解结果（板块模板 → 11 个高档节点 + 结构化/质检/关系节点）</Empty>}
    </Card>
    <Modal open={imp} onClose={() => setImp(false)} title="导入技能（SKILL.md）" width={640}>
      <div className="small muted" style={{ marginBottom: 8 }}>粘贴技能 Markdown（含 frontmatter 更佳）。系统将按标题自动拆解为通用步骤节点。</div>
      <Textarea style={{ minHeight: 300 }} value={body} onChange={e => setBody(e.target.value)} placeholder="---\nname: my-skill\n---\n# 第一步 …" />
      <div className="row right mt"><Btn onClick={() => setImp(false)}>取消</Btn><Btn primary onClick={async () => { try { const r = await post('/api/skills', { body }); toast(`已导入 ${r.id}，拆解出 ${r.workflow} 个节点`); setImp(false); setBody(''); refreshBoot(); } catch (e) { toast(e.message, 'err'); } }}>导入</Btn></div>
    </Modal>
  </div>;
}

function Profile() {
  const { boot, refreshBoot, toast } = useApp(); const [name, setName] = useState(boot.settings?.['profile.name'] || ''); const [text, setText] = useState(boot.settings?.['profile.research'] || ''); const [fields, setFields] = useState(boot.settings?.['tracker.userResearchFields'] || ['cs']);
  const nameV = boot.settings?.['profile.name'] || '', researchV = boot.settings?.['profile.research'] || '';
  useEffect(() => { setName(nameV); setText(researchV); }, [nameV, researchV]);
  return <div className="grid g23"><Card title="研究背景（个性化分析依据）">
    <Field label="称呼"><Input value={name} onChange={e => setName(e.target.value)} /></Field>
    <Field label="研究背景" hint="注入板块 10/11 与追踪器判定"><Textarea style={{ minHeight: 280 }} value={text} onChange={e => setText(e.target.value)} placeholder={'研究方向：例如 近眼显示 / 计算成像\n关注问题：…\n当前课题：…\n已读代表工作：…\n偏好方法与评价标准：…'} /></Field>
    <Field label="关注的学科领域（追踪器优先精读）"><div className="row">{Object.entries({ cs: '计算机', math: '数学', physics: '物理' }).map(([k, l]) => <Toggle key={k} checked={fields.includes(k)} onChange={v => setFields(f => v ? [...f, k] : f.filter(x => x !== k))} label={l} />)}</div></Field>
    <div className="row right mt"><Btn primary onClick={async () => { await put('/api/settings', { 'profile.name': name, 'profile.research': text, 'tracker.userResearchFields': fields }); refreshBoot(); toast('已保存'); }}>保存</Btn></div>
  </Card><Card title="说明"><div className="small" style={{ lineHeight: 1.8 }}>板块 10「与我的研究关联」和板块 11「核心要点/研究启示」会读取此背景做个性化分析；追踪器用「关注领域」给重大进展打分排序，决定自动精读优先级。背景以最高优先级（priority 1）装入上下文，软上限 700 tokens。</div></Card></div>;
}

function Pipeline() {
  const { boot, refreshBoot, toast } = useApp(); const s = boot.settings || {};
  // 只在对应设置值真正变化时重置表单；bootstrap 轮询（对象引用变化）不再覆盖用户正在编辑的输入
  const vSc = s['pipeline.shortCircuitTokens'], vQa = s['pipeline.qaCritic'], vFig = s['pipeline.maxFiguresPerCall'], vBudget = s['agent.budgetTokens'], vWait = s['agent.maxWaitingRuns'];
  const [d, setD] = useState({}); useEffect(() => setD({ sc: vSc, qa: vQa, fig: vFig, budget: vBudget, wait: vWait }), [vSc, vQa, vFig, vBudget, vWait]);
  const save = async () => { await put('/api/settings', { 'pipeline.shortCircuitTokens': +d.sc, 'pipeline.qaCritic': !!d.qa, 'pipeline.maxFiguresPerCall': +d.fig, 'agent.budgetTokens': +d.budget, 'agent.maxWaitingRuns': +d.wait }); refreshBoot(); toast('已保存'); };
  return <div className="grid g23"><Card title="流水线与上下文编译"><div className="grid" style={{ gap: 12 }}>
    <Field label="直通阈值（tokens）" hint="全文 ≤ 阈值时跳过分片精读，零信息损失"><Input type="number" value={d.sc ?? ''} onChange={e => setD({ ...d, sc: e.target.value })} /></Field>
    <Toggle checked={!!d.qa} onChange={v => setD({ ...d, qa: v })} label="QA 模型评审（模型模式下的第二道评审）" />
    <Field label="板块 6 图表分批大小"><Input type="number" value={d.fig ?? ''} onChange={e => setD({ ...d, fig: e.target.value })} /></Field>
    <Field label="Agent 任务包预算（tokens）" hint="无模型时每个自包含任务包的输入预算"><Input type="number" value={d.budget ?? ''} onChange={e => setD({ ...d, budget: e.target.value })} /></Field>
    <Field label="最大同时等待 Agent 的运行数" hint="超出后排入队列，避免任务堆积"><Input type="number" value={d.wait ?? ''} onChange={e => setD({ ...d, wait: e.target.value })} /></Field>
    <div className="row right"><Btn primary onClick={save}>保存</Btn></div>
  </div></Card><Card title="编译策略"><div className="small" style={{ lineHeight: 1.8 }}>上下文编译器按优先级（元数据/摘要=1，主相关章节=2，次相关=3，参考文献=4）装入，软上限截断，剩余预算二次扩展被截断项；每项写入账本（tokens / of / truncated / dropped），可在运行页节点详情查看。令牌估算：CJK ×1.1 + 其他字符 /3.4。</div></Card></div>;
}

const PRICING_TPL = '{\n  "default": { "in": 0, "out": 0 },\n  "provider/model": { "in": 0, "out": 0 }\n}';
function Cost() {
  const { boot, refreshBoot, toast } = useApp(); const s = boot.settings || {};
  const raw = s['llm.pricing'];
  const initial = typeof raw === 'string' ? raw : raw ? JSON.stringify(raw, null, 2) : PRICING_TPL;
  const dailyV = s['llm.dailyBudgetUsd'] ?? 0, monthlyV = s['llm.monthlyBudgetUsd'] ?? 0;
  const [d, setD] = useState({});
  useEffect(() => setD({ price: initial, daily: dailyV, monthly: monthlyV }), [initial, dailyV, monthlyV]);
  const usage = usePoll('/api/usage', 15000);
  const u = usage.data; const b = u?.budget;
  const save = async () => {
    let parsed = null;
    if (d.price && d.price.trim()) { try { parsed = JSON.parse(d.price); } catch { toast('价格表不是合法 JSON'); return; } }
    await put('/api/settings', { 'llm.pricing': parsed, 'llm.dailyBudgetUsd': +d.daily || 0, 'llm.monthlyBudgetUsd': +d.monthly || 0 });
    refreshBoot(); toast('已保存');
  };
  return <div className="grid g23"><div className="grid" style={{ gap: 16 }}>
    <Card title="成本预算与熔断">
      <div className="grid" style={{ gap: 12 }}>
        <Field label="模型价格表（USD / 1M tokens，JSON）" hint='键可用 "provider/model" 或 "model"，未匹配走 default；0 表示不计价'>
          <Textarea rows={8} value={d.price ?? ''} onChange={e => setD({ ...d, price: e.target.value })} spellCheck={false} />
        </Field>
        <Field label="每日预算上限（USD）" hint="当日累计费用达到上限后，发起任何模型调用前直接拒绝；0 表示不限">
          <Input type="number" min="0" step="0.01" value={d.daily ?? ''} onChange={e => setD({ ...d, daily: e.target.value })} />
        </Field>
        <Field label="每月预算上限（USD）" hint="自然月累计；0 表示不限">
          <Input type="number" min="0" step="0.01" value={d.monthly ?? ''} onChange={e => setD({ ...d, monthly: e.target.value })} />
        </Field>
        <div className="row right"><Btn primary onClick={save}>保存</Btn></div>
      </div>
    </Card>
    <Card title="说明"><div className="small" style={{ lineHeight: 1.8 }}>每次成功的 LLM 调用按当时价格表把费用记入 <span className="mono">llm_calls.cost</span>；调用前检查今日/本月累计费用是否已达上限，达到即抛「预算熔断」（流水线按链路失败转 Agent）。价格表覆盖填入 <span className="mono">provider/model</span> 精确键、<span className="mono">model</span> 通用键与 <span className="mono">default</span> 兜底。成本数据同时展示在仪表盘「成本与预算」卡片。</div></Card>
  </div><div className="grid" style={{ gap: 16 }}>
    <Card title="当前用量" extra={<Btn sm ghost onClick={() => usage.refresh()}>刷新</Btn>}>
      {u ? <>
        <KV items={[['累计调用', fmt.n(u.calls?.c)], ['累计费用', '$' + (+(u.calls?.cost || 0)).toFixed(4)], ['今日费用', `$${(b?.dailyCostUsd ?? 0).toFixed(4)}${b?.dailyLimitUsd > 0 ? ' / 上限 $' + b.dailyLimitUsd : '（未设上限）'}`], ['本月费用', `$${(b?.monthlyCostUsd ?? 0).toFixed(4)}${b?.monthlyLimitUsd > 0 ? ' / 上限 $' + b.monthlyLimitUsd : '（未设上限）'}`]]} />
        {b?.blocked ? <Err msg={'预算已用尽：' + b.reason + '（模型调用将被拒绝，调高上限或设为 0 后恢复）'} /> : <div className="small muted mt">预算检查通过：未达日/月上限（模型调用前检查）。</div>}
      </> : <Spin />}
    </Card>
    <Card title="按模型用量">
      {u?.byModel?.length ? <div className="log">{u.byModel.map((x, i) => <div key={i} className="log-i"><span className="log-t">{x.calls} 次</span><span>{x.provider}/{x.model} · 入 {fmt.k(x.tokens_in)} / 出 {fmt.k(x.tokens_out)} · ${(+(x.cost || 0)).toFixed(4)}</span></div>)}</div> : <Empty icon="📊">暂无调用记录</Empty>}
    </Card>
    <Card title="近 14 日用量">
      {u?.byDay?.length ? <div className="log">{u.byDay.map((x, i) => <div key={i} className="log-i"><span className="log-t">{x.d}</span><span>{x.calls} 次 · {fmt.k(x.tokens)} tokens · ${(+(x.cost || 0)).toFixed(4)}</span></div>)}</div> : <Empty icon="📊">暂无调用记录</Empty>}
    </Card>
  </div></div>;
}

function TrackerCfg() {
  const { boot, refreshBoot, toast } = useApp(); const labs = boot.labs || []; const s = boot.settings || {}; const [l, setL] = useState(labs); const [o, setO] = useState({ key: s['tracker.openalexKey'] || '', mailto: s['tracker.mailto'] || '', ff: s['tracker.fieldFilter'] });
  useEffect(() => { setL(labs); setO({ key: s['tracker.openalexKey'] || '', mailto: s['tracker.mailto'] || '', ff: s['tracker.fieldFilter'] }); }, [labs.length, s['tracker.openalexKey']]);
  return <div className="grid g23"><Card title="追踪的实验室" extra={<Btn sm onClick={() => setL(x => [...x, { id: 'new-lab-' + Date.now(), name: '', ror: [], oaInst: [], aliases: [], github: [], color: '#6366f1', since: '2015-01-01' }])}>＋ 添加</Btn>}>
    {l.map((x, i) => <div key={x.id} className="card" style={{ padding: 10, marginBottom: 8 }}><div className="grid g3">
      <Field label="名称"><Input value={x.name} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, name: e.target.value } : y))} /></Field>
      <Field label="ROR ID（OpenAlex 机构）"><Input value={x.ror?.join(',') || ''} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, ror: e.target.value.split(',').map(s => s.trim()).filter(Boolean) } : y))} /></Field>
      <Field label="OpenAlex 机构 ID"><Input value={x.oaInst?.join(',') || ''} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, oaInst: e.target.value.split(',').map(s => s.trim()).filter(Boolean) } : y))} /></Field>
      <Field label="别名（原始机构串，逗号分隔）"><Input value={x.aliases?.join(',') || ''} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, aliases: e.target.value.split(/[,，]/).map(s => s.trim()).filter(Boolean) } : y))} /></Field>
      <Field label="GitHub 组织"><Input value={x.github?.join(',') || ''} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, github: e.target.value.split(',').map(s => s.trim()).filter(Boolean) } : y))} /></Field>
      <Field label="起点日期 / 颜色"><div className="row"><Input value={x.since} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, since: e.target.value } : y))} /><input type="color" value={x.color} onChange={e => setL(a => a.map((y, k) => k === i ? { ...y, color: e.target.value } : y))} style={{ width: 40, height: 32, border: '1px solid var(--line)', borderRadius: 8 }} /></div></Field>
    </div><Btn sm danger onClick={() => setL(a => a.filter((_, k) => k !== i))}>移除</Btn></div>)}
    <Card title="OpenAlex 与字段过滤" className="mt"><div className="grid" style={{ gap: 10 }}>
      <Field label="OpenAlex API Key（可选，提升日预算）"><Input value={o.key} onChange={e => setO({ ...o, key: e.target.value })} /></Field>
      <Field label="mailto（礼貌池）"><Input value={o.mailto} onChange={e => setO({ ...o, mailto: e.target.value })} /></Field>
      <Toggle checked={!!o.ff} onChange={v => setO({ ...o, ff: v })} label="仅保留 CS / 数学 / 物理领域的论文" />
    </div></Card>
    <div className="row right mt"><Btn primary onClick={async () => { await put('/api/settings', { 'tracker.labs': l.filter(x => x.name), 'tracker.openalexKey': o.key, 'tracker.mailto': o.mailto, 'tracker.fieldFilter': o.ff }); refreshBoot(); toast('已保存'); }}>保存</Btn></div>
  </Card><Card title="不遗漏策略"><ol className="small" style={{ lineHeight: 1.8, paddingLeft: 18 }}>五路发现源并集：OpenAlex 机构 ROR、原始机构串、arXiv 花名册 + 首页核验、arXiv 进展短语（solved / first proof…）、GitHub 组织。</ol><div className="small muted mt">三级分诊（confirmed / rejected / needs_review）+ 索引滞后补收（late）+ 覆盖审计页，保证每条收录/排除可审计。「绝对零遗漏」无法保证（受上游索引覆盖与预算限制），策略是召回最大化 + 可审计。</div></Card></div>;
}

function AgentPanel() {
  const { boot, toast } = useApp(); const t = usePoll('/api/agent/tasks?limit=50', 8000); const [task, setTask] = useState(null); const [cleaning, setCleaning] = useState(false);
  const items = t.data?.items || [];
  const cleanup = async () => {
    setCleaning(true);
    try { const r = await post('/api/agent/cleanup', {}); t.refresh(); toast(`已取消 ${r.cancelled} 条过期任务 · 交还 ${r.handedOver} 条 · 回收等待运行 ${r.recovered} 个`); }
    catch (e) { toast(e.message, 'err'); } finally { setCleaning(false); }
  };
  return <div className="grid g23">
    <Card title={`待处理任务（${t.data?.pending ?? 0}）`} extra={<div className="row"><Btn sm onClick={() => dl('/api/agent/export')}>导出 NDJSON</Btn><Btn sm disabled={cleaning} onClick={cleanup}>清理过期</Btn><Btn sm onClick={async () => { const ok = await copy('请接管 PaperFlow 的待处理任务：循环执行 `node scripts/agent-bridge.mjs next` 领取任务，阅读临时目录（PAPERFLOW_TMP，默认系统临时目录）下 paperflow/tasks/<id>.md 中的完整指令，严格按输出要求写出结果文件，再用 `node scripts/agent-bridge.mjs submit <id> <结果文件>` 提交，直到没有待处理任务。'); toast(ok ? '接管提示词已复制' : '复制失败'); }}>复制接管提示词</Btn></div>}>
      {items.filter(x => x.status === 'pending').length === 0 ? <Empty icon="🤖">没有待处理的 Agent 任务</Empty> : items.filter(x => x.status === 'pending').map(x => <div key={x.id} className="paper-row"><div><div className="paper-t" onClick={() => setTask(x)}>{x.title}</div><div className="paper-m"><span className="mono">{x.id}</span><span>{x.paper_title}</span><span>{x.node_key}</span><span>预估 {fmt.k(x.est_tokens)} tok</span><span>{fmt.ago(x.created_at)}</span><Chip status={x.run_status} /></div></div><div className="row"><Btn sm onClick={() => setTask(x)}>查看指令</Btn>{x.run_id && <Btn sm primary onClick={() => nav0('/run/' + x.run_id)}>运行页提交</Btn>}</div></div>)}
      <div className="small muted mt">最近完成 {items.filter(x => x.status !== 'pending').length} 条</div>
    </Card>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <Card title="接管机制"><div className="small" style={{ lineHeight: 1.75 }}>三种桥接：① 本页面 / 运行页直接粘贴结果；② CLI（scripts/agent-bridge.mjs：next / list / submit）；③ HTTP（POST /api/agent/next 领取〔GET 兼容保留〕，POST /api/agent/tasks/:id/submit 提交）。默认路由：默认由 Agent 处理（后台自动任务如速读/评审/自动深读生成待认领任务）；有可用模型时，<b>手动导入的论文与手动激活的运行/流水线队列</b>（精读 / 批量精读 / 手动解读）由 provider 执行；显式设置 <code>tracker.agentOnly=false</code> 才会让后台自动任务也走 provider。等待期间运行释放并发槽；「清理过期」取消超过 24 小时未领取的旧 pending 任务并回收无执行器的等待运行（绑定的等待运行默认保留给 Agent，不会自动交还）；有模型时可点「交接给模型」把 pending 任务交给模型重试，也可在流水线对单个运行「切模型 / 切 Agent」。每日材料速读在采集完成后立即触发：默认 Agent 模式生成 digest 待认领任务；模型模式（<code>tracker.agentOnly=false</code>）由 provider 直接写 briefs 并按实际产出计配额，同时取消未认领的 digest 任务。</div><KV items={[['当前模式', boot.router?.mode === 'model' ? '模型' : 'Agent'], ['手动导入/手动激活', boot.router?.manualRoute === 'model' ? 'provider 直连' : 'Agent'], ['待处理任务', boot.router?.pendingAgent ?? 0]]} /></Card>
      {task && <Card title={`指令预览 · ${task.id}`}><textarea className="in ta" style={{ minHeight: 240 }} readOnly value={task.instruction} /><div className="row mt"><Btn sm onClick={() => downloadText(task.id + '.md', task.instruction)}>下载</Btn><Btn sm onClick={async () => { await copy(task.instruction); toast('已复制'); }}>复制</Btn>{task.run_id && <Btn sm primary onClick={() => nav0('/run/' + task.run_id)}>去运行页提交</Btn>}</div></Card>}
    </div>
  </div>;
}
function nav0(p) { location.hash = '#' + p; }

function MathUniverse() {
  const { boot, refreshBoot, toast } = useApp();
  const st = usePoll('/api/mathuniverse/status', 15000);
  const s = boot.settings || {};
  const sDir = s['mathuniverse.dir'] || ''; const sAuto = s['mathuniverse.autoSync'] !== false;
  const [dir, setDir] = useState(sDir);
  const [auto, setAuto] = useState(sAuto);
  const [busy, setBusy] = useState(false);
  useEffect(() => { setDir(sDir); setAuto(sAuto); }, [sDir, sAuto]);
  const save = async (patch) => { try { await put('/api/settings', patch); refreshBoot(); st.refresh(); toast('已保存并同步展示'); } catch (e) { toast(e.message, 'err'); } };
  const sync = async (force) => {
    setBusy(true);
    try { const r = await post('/api/mathuniverse/sync', { force }); st.refresh(); toast(r.skipped ? `未同步：${r.skipped === 'no-main' ? '目录中没有 main.html' : r.skipped === 'auto-sync-off' ? '自动同步已关闭' : r.skipped}` : `已同步 · 主页${r.changed ? '已更新' : '无变化'} · 材料页写入 ${r.pages} · 清理残留 ${r.pruned}`); }
    catch (e) { toast(e.message, 'err'); } finally { setBusy(false); }
  };
  const last = st.data?.lastSync;
  return <div className="grid" style={{ gap: 14 }}>
    <Card title="MathUniverse 展示（/math-universe/main.html）" extra={<div className="row"><Btn sm onClick={() => window.open('/math-universe/main.html', '_blank', 'noopener')}>打开展示页</Btn></div>}>
      <div className="small" style={{ lineHeight: 1.75 }}>单一数据源：展示页内嵌的 db-data（AI 前沿 / 时间线 / 事件日志 / 材料索引）与 <code>materials/&lt;paper_id&gt;.html</code> 全部由 PaperFlow 数据库实时生成（事件台账对齐 + 里程碑 + 论文速读），不再维护 <code>ai-progress.json</code> 或手工复制的 materials；<code>overrides.json</code> 只覆盖措辞与精选事件、不改台账事实。设置保存、调度器每次 tick 与「立即同步」都会触发同步，无变化不写盘，残留材料页自动清理，备份写入系统临时目录。</div>
      <div className="grid g2 mt" style={{ gap: 12 }}>
        <Field label="展示目录" hint="留空 = 仓库内 math-universe/；可填绝对路径或相对仓库路径"><Input value={dir} placeholder="math-universe" onChange={e => setDir(e.target.value)} /></Field>
        <Field label="自动同步"><Toggle checked={auto} onChange={v => { setAuto(v); save({ 'mathuniverse.autoSync': v }); }} label="设置更新 / 调度器 tick 时自动同步（无变化不写盘）" /></Field>
      </div>
      <div className="row mt"><Btn onClick={() => save({ 'mathuniverse.dir': dir.trim() })}>保存目录</Btn><Btn primary disabled={busy} onClick={() => sync(false)}>立即同步</Btn><Btn disabled={busy} onClick={() => sync(true)}>强制重建</Btn></div>
      {st.data && <div className="mt"><KV items={[['主页面', st.data.main ? '存在' : '缺失（放入 main.html 后点立即同步）'], ['展示网址', st.data.url], ['覆盖层', st.data.overrides || '无'], ['自动同步', st.data.autoSync ? '开' : '关'], ['上次同步', last?.at ? `${new Date(last.at).toLocaleString('zh-CN')} · 主页${last.changed ? '已更新' : '无变化'} · 材料 ${last.pages} 页 · 清理 ${last.pruned} · ${Object.entries(last.counts || {}).map(([k, n]) => `${k}:${n}`).join(' ')}` : '—']]} /></div>}
    </Card>
  </div>;
}

function Data() {
  const st = usePoll('/api/stats', 15000); useApp(); const s = st.data;
  return <div className="grid g2">
    <Card title="存储"><KV items={[['数据库', `${s?.storage?.dbMB ?? '—'} MB`], ['已解析文档', s?.storage?.docs], ['论文 PDF', s?.papers?.withPdf], ['运行', s?.runs?.total], ['LLM 调用', s?.llm?.calls]]} /></Card>
    <Card title="备份与恢复"><div className="small" style={{ lineHeight: 1.7 }}>备份 zip 含 <code>paperflow.sqlite</code> 快照（凭据已清空）、全部业务表 JSON（凭据已脱敏）、PDF/TeX 附件、<code>RESTORE.md</code> 与 <code>restore.mjs</code>；解压到 data/ 目录、按需运行 <code>node restore.mjs</code> 后重启即可恢复，凭据需重新填写。</div><div className="row mt"><Btn primary onClick={() => dl('/api/backup')}>下载全库备份</Btn></div></Card>
    <Card title="批量导出"><div className="small muted" style={{ marginBottom: 8 }}>导出全部论文（最多 2000 篇，按导入时间倒序；不按筛选）</div><div className="row"><Btn onClick={() => dl('/api/papers/export?format=bibtex')}>BibTeX</Btn><Btn onClick={() => dl('/api/papers/export?format=ris')}>RIS</Btn><Btn onClick={() => dl('/api/papers/export?format=zotero')}>Zotero</Btn><Btn onClick={() => dl('/api/papers/export?format=csv')}>CSV</Btn><Btn onClick={() => dl('/api/papers/export?format=json')}>JSON</Btn></div></Card>
  </div>;
}
