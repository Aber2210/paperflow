// 导出中心：单篇（MD / JSON / HTML / DOCX / PPTX）· 批量（BibTeX / CSV / JSON）· 全库备份
import React, { useState } from 'react';
import { useFetch, useDebounced, dl, qs } from '../api.js';
import { nav } from '../app.jsx';
import { Card, Btn, Input, Select, Empty, Markdown } from '../ui.jsx';

const SINGLE = [['md', 'Markdown', '11 板块 + 核心卡片 + QA，可脱离系统阅读'], ['json', 'JSON', '完整结构：板块 data、图表、引用边、账本'], ['html', 'HTML', '自带样式的独立网页，可直接分享'], ['docx', 'Word', '标题/列表/表格映射为 Word 样式，适合二次编辑'], ['pptx', 'PowerPoint', '板块 → 页，--- 分页，要点列表 → 项目符号'], ['ris', 'RIS', 'EndNote / Zotero / NoteExpress 通用引文格式']];
const BULK = [['bibtex', 'BibTeX', '.bib'], ['ris', 'RIS 引文', '.ris'], ['zotero', 'Zotero (CSL-JSON)', '.json'], ['csv', 'CSV 表格', '.csv'], ['json', 'JSON', '.json']];

const ExportRow = React.memo(function ExportRow({ p, onPreview }) {
  return <div className="paper-row"><div><div className="paper-t" onClick={() => nav('/library/' + p.id)}>{p.title}</div><div className="paper-m">{p.status === 'read' ? SINGLE.map(([k, l]) => <Btn key={k} sm ghost onClick={() => dl(`/api/papers/${p.id}/export?format=${k}`)}>{l}</Btn>) : <span className="muted">尚未精读</span>}</div></div><div className="row">{p.status === 'read' && <Btn sm onClick={() => fetch(`/api/papers/${p.id}/export?inline=md`).then(r => r.text()).then(onPreview)}>预览</Btn>}</div></div>;
});

export default function Exports() {
  const [f, setF] = useState({ source: '', status: 'read', field: '', q: '' });
  const qDeb = useDebounced(f.q, 300);
  const qk = qs({ ...f, q: qDeb, size: 200 });
  const list = useFetch('/api/papers' + qk, [qk]);
  const [preview, setPreview] = useState(null);
  const items = list.data?.items || [];
  const bulkUrl = (fmt) => '/api/papers/export?format=' + fmt + qs({ ...f, q: qDeb, status: '' });
  return <div className="grid g23">
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <div className="page-h" style={{ marginBottom: 0 }}><div><h1>导出中心</h1><p>单篇精读成果多格式导出；批量引文/表格；全库备份</p></div><div className="actions"><Btn primary onClick={() => dl('/api/backup')}>⬇ 全库备份 (zip)</Btn></div></div>
      <div className="row"><Input placeholder="搜索…" value={f.q} onChange={e => setF({ ...f, q: e.target.value })} style={{ maxWidth: 240 }} /><Select value={f.source} onChange={e => setF({ ...f, source: e.target.value })}><option value="">全部来源</option><option value="manual">手动</option><option value="tracker">追踪</option></Select><Select value={f.status} onChange={e => setF({ ...f, status: e.target.value })}><option value="">全部状态</option><option value="read">已精读</option><option value="new">未精读</option></Select><span className="muted small">{items.length} 篇</span></div>
      <Card pad={false}>
        {items.length === 0 ? <Empty icon="📦">没有符合条件的论文</Empty> : items.map(p => <ExportRow key={p.id} p={p} onPreview={setPreview} />)}
      </Card>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
      <Card title="单篇格式">{SINGLE.map(([k, l, d]) => <div key={k} style={{ padding: '6px 0', borderBottom: '1px solid var(--line2)' }}><b>{l}</b> <span className="mono muted small">.{k}</span><div className="small muted">{d}</div></div>)}</Card>
      <Card title="批量导出（按当前筛选，不含状态限制）">{BULK.map(([k, l]) => <div key={k} className="row" style={{ marginBottom: 6 }}><Btn onClick={() => dl(bulkUrl(k))}>{l}</Btn><span className="muted small">{({ bibtex: '引文条目，含 arXiv/DOI', ris: '通用引文格式（EndNote/Zotero）', zotero: 'CSL-JSON，可直接导入 Zotero', csv: '元数据 + 标签 + 评分 + 一句话', json: '含完整 reading' })[k]}</span></div>)}</Card>
      <Card title="全库备份"><div className="small" style={{ lineHeight: 1.7 }}>备份 zip 含 <code>paperflow.sqlite</code> 快照（凭据已清空）、全部业务表 JSON（凭据已脱敏）、PDF/TeX 附件与 <code>RESTORE.md</code> / <code>restore.mjs</code>。解压到 data/ 目录、按需运行 <code>node restore.mjs</code> 后重启即可恢复；凭据需重新填写。</div><Btn className="mt" onClick={() => dl('/api/backup')}>下载备份</Btn></Card>
      {preview && <Card title="Markdown 预览" extra={<Btn sm ghost onClick={() => setPreview(null)}>关闭</Btn>}><div style={{ maxHeight: 480, overflow: 'auto' }}><Markdown src={preview} /></div></Card>}
    </div>
  </div>;
}
