// PaperFlow 前端入口：应用外壳（侧栏 + 路由 + 全局状态）
import React, { useEffect, useState, Component, useCallback, useMemo, lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { usePoll } from './api.js';
import { AppCtx, nav, useRoute } from './app.jsx';
import { Chip, Spin, useToast } from './ui.jsx';
import Dashboard from './pages/Dashboard.jsx';
import Library from './pages/Library.jsx';
import Search from './pages/Search.jsx';
import Pipeline from './pages/Pipeline.jsx';
import Paper from './pages/Paper.jsx';
import Tracker from './pages/Tracker.jsx';
import Settings from './pages/Settings.jsx';
import Exports from './pages/Exports.jsx';
import ImportModal from './pages/blocks/ImportModal.jsx';
// 图谱页（d3-force）与运行详情（React Flow / @xyflow）拆成独立 chunk，按需加载：
// 首屏主包不再包含 pdfjs、@xyflow/react 与对应样式（R8-P1-09）
const Graph = lazy(() => import('./pages/Graph.jsx'));
const Workflow = lazy(() => import('./pages/Workflow.jsx'));

class Boundary extends Component {
  constructor(p) { super(p); this.state = { e: null }; }
  static getDerivedStateFromError(e) { return { e }; }
  render() { return this.state.e ? <div className="crash"><h2>页面渲染出错</h2><pre>{String(this.state.e.stack || this.state.e)}</pre><button className="btn primary" onClick={() => this.setState({ e: null })}>重试</button></div> : this.props.children; }
}

// 主定位是「可视化流水线式论文解读与管理」，AI 学术追踪是喂进流水线的一路论文来源，排在后面。
const NAV = [['', '📊', '仪表盘'], ['library', '📚', '论文库'], ['search', '🔎', '检索问答'], ['pipeline', '🧭', '流水线'], ['tracker', '📡', 'AI 学术追踪'], ['graph', '🕸️', '关系图谱'], ['exports', '📦', '导出中心'], ['settings', '⚙️', '设置']];

const EMPTY_BOOT = { router: {}, collections: [], skills: [], prompts: [], settings: {}, labs: [], tracker: {}, activeRuns: [] };

function Shell() {
  const route = useRoute(); const [toast, toasts] = useToast();
  const boot = usePoll('/api/bootstrap', 8000);
  // 导入对话框挂在外壳层：切到其它菜单再回来不会丢会话（已填链接 / 导入结果 / 进行中的请求）
  const [importOpen, setImportOpen] = useState(false); const [importTick, setImportTick] = useState(0);
  const routeKey = route.path + '?' + route.query.toString();
  const first = route.parts[0]; const importParam = route.query.get('import'); const sec = route.parts[1];
  useEffect(() => { if (first === 'library' && !sec && importParam === '1') setImportOpen(true); }, [first, sec, importParam]);
  useEffect(() => { document.title = 'PaperFlow · ' + (NAV.find(n => n[0] === (first || ''))?.[2] || ''); }, [first]);
  const b = boot.data || EMPTY_BOOT;
  const refreshBoot = boot.refresh;
  const openImport = useCallback(() => setImportOpen(true), []);
  const closeImport = useCallback(() => setImportOpen(false), []);
  const importDone = useCallback(() => { setImportTick(t => t + 1); refreshBoot(); }, [refreshBoot]);
  // ctx 与 page 记忆化：bootstrap 轮询/无关状态更新时保持引用稳定，避免全站页面重渲染
  const ctx = useMemo(() => ({ boot: b, bootLoading: boot.loading, refreshBoot, toast, nav, route, importOpen, openImport, closeImport, importTick }), [b, boot.loading, refreshBoot, toast, routeKey, importOpen, closeImport, importTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const page = useMemo(() => {
    const [a, id] = route.parts;
    if (!a) return <Dashboard />;
    if (a === 'library') return id ? <Paper id={id} /> : <Library />;
    if (a === 'search') return <Search />;
    if (a === 'pipeline') return <Pipeline />;
    // 任务无 run_id（如事件核查任务 run_id=null）时不应跳到 /run/null（台账 BL-34 F-7）
    if (a === 'run') return id && id !== 'null' && id !== 'undefined' ? <Suspense fallback={<div className="empty"><Spin>加载工作流画布…</Spin></div>}><Workflow id={id} /></Suspense> : <div className="empty">运行不存在</div>;
    if (a === 'tracker') return <Tracker />;
    if (a === 'graph') return <Suspense fallback={<div className="empty"><Spin>加载关系图谱…</Spin></div>}><Graph /></Suspense>;
    if (a === 'exports') return <Exports />;
    if (a === 'settings') return <Settings tab={route.query.get('tab')} />;
    return <div className="empty">页面不存在</div>;
  }, [routeKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const waiting = b.router?.pendingAgent || 0; const active = b.activeCount ?? b.activeRuns?.length ?? 0;
  const model = b.router?.mode === 'model';
  const manualModel = b.router?.manualRoute === 'model';
  const pres = b.router?.presence; const presT = pres?.active && pres.until ? new Date(pres.until).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : null;
  return <AppCtx.Provider value={ctx}>
    <div className="app">
      <aside className="side">
        <div className="brand" onClick={() => nav('/')}><span className="logo">PF</span><div><b>PaperFlow</b><span>论文深读解读器</span></div></div>
        <nav>
          {NAV.map(([k, i, l]) => <button key={k} className={'nav-i' + (route.parts[0] === k || (!k && !route.parts[0]) ? ' active' : '')} onClick={() => nav(k ? '/' + k : '/')}>
            <span className="nav-ic">{i}</span><span>{l}</span>{k === 'pipeline' && waiting > 0 && <span className="nav-badge agent">{waiting}</span>}{k === 'pipeline' && active > 0 && <span className="nav-badge run">{active}</span>}
          </button>)}
          {b.activeRuns?.length > 0 && <div className="side-runs">{b.activeRuns.slice(0, 4).map(r => <button key={r.id} className="side-run" onClick={() => nav('/run/' + r.id)}><span className="dot run" /><span className="side-run-t">{r.paper?.title}</span><span className="side-run-p">{Math.round(r.progress * 100)}%</span></button>)}</div>}
          <button className={'nav-i' + (importOpen ? ' active' : '')} onClick={openImport} title="导入论文（arXiv / DOI 链接，或上传 PDF / TeX）"><span className="nav-ic">＋</span><span>导入论文</span></button>
        </nav>
        <div className="side-f">
          <Chip status={!boot.data ? 'idle' : model ? 'running' : 'waiting_agent'} label={!boot.data ? '读取状态…' : model ? 'Provider 模式' : 'Agent 模式'} />
          <div className="side-sub">{!boot.data ? '正在获取路由状态…' : model ? `高档 ${b.router.high} · 低档 ${b.router.low} 个模型可用 · 后台自动任务也走 provider` : (manualModel ? `默认 Agent 处理${presT ? `（会话租约至 ${presT}）` : ''} · 手动导入论文与手动激活走 provider（高 ${b.router.high} / 低 ${b.router.low} 个模型）` : (presT ? `Agent 运行中 · 租约至 ${presT}` : '未配置模型 · 任务交由 Agent'))}</div>
        </div>
      </aside>
      <main className="main">{page}</main>
    </div>
    <ImportModal open={importOpen} onClose={closeImport} onDone={importDone} />
    {toasts}
  </AppCtx.Provider>;
}

createRoot(document.getElementById('root')).render(<Boundary><Shell /></Boundary>);
