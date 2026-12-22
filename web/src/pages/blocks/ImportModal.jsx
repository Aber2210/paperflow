// 导入论文对话框（链接 / 上传 PDF·TeX）。
// 挂在外壳层而不是论文库页面里：切到其它菜单再回来时，已填的链接、导入结果、进行中的请求都不会丢。
import React, { useRef, useState } from 'react';
import { post, fmt } from '../../api.js';
import { nav, useApp } from '../../app.jsx';
import { Btn, Chip, Input, Modal, Field, Err, Spin, Tabs } from '../../ui.jsx';

export default function ImportModal({ open, onClose, onDone }) {
  const { toast } = useApp();
  const [tab, setTab] = useState('link'); const [url, setUrl] = useState(''); const [busy, setBusy] = useState(false); const [res, setRes] = useState(null); const [over, setOver] = useState(false); const [file, setFile] = useState(null); const [meta, setMeta] = useState({}); const [err, setErr] = useState('');
  const fileRef = useRef();
  // 导入请求进行中不允许关闭：否则请求回来了也没有界面接住
  const close = () => { if (busy) return; onClose(); };
  const doLink = async () => { setBusy(true); setErr(''); try { const r = await post('/api/import/link', { url }); setRes(r); } catch (e) { setErr(e.message); } finally { setBusy(false); } };
  const doUpload = async () => { if (!file) return setErr('请先选择 PDF / TeX / zip 文件'); setBusy(true); setErr(''); try { const fd = new FormData(); fd.append('file', file); for (const [k, v] of Object.entries(meta)) if (v) fd.append(k, v); const r = await post('/api/import/upload', fd, true); setRes(r); } catch (e) { setErr(e.message); } finally { setBusy(false); } };
  const again = () => { setRes(null); setUrl(''); setFile(null); setMeta({}); setErr(''); if (fileRef.current) fileRef.current.value = ''; };
  return <Modal open={open} onClose={close} title="导入论文" width={620}>
    {!res ? <>
      <Tabs value={tab} onChange={setTab} tabs={[['link', '链接（arXiv / DOI）'], ['file', '上传 PDF / TeX']]} />
      {tab === 'link' ? <div className="grid" style={{ gap: 10 }}>
        <Field label="论文链接" hint="支持 arxiv.org/abs、arXiv PDF、DOI 或 OpenAlex 地址；无需代理"><Input value={url} onChange={e => setUrl(e.target.value)} placeholder="https://arxiv.org/abs/1706.03762" onKeyDown={e => e.key === 'Enter' && !busy && doLink()} /></Field>
        <div className="muted small">导入后自动抓取元数据（作者、摘要、发表信息）、PDF 全文与 TeX 源码包；重复导入会识别为已存在。</div>
      </div> : <div className="grid" style={{ gap: 10 }}>
        <div className={'drop' + (over ? ' over' : '')} onDragOver={e => { e.preventDefault(); setOver(true); }} onDragLeave={() => setOver(false)} onDrop={e => { e.preventDefault(); setOver(false); const f = e.dataTransfer.files[0]; if (f) setFile(f); }} onClick={() => fileRef.current?.click()}>
          {file ? <b>{file.name} · {fmt.k(file.size)} 字节</b> : <>拖拽 PDF 或 TeX 源码包（.tex / .zip / .tar.gz）到此处，或点击选择</>}
          <input ref={fileRef} type="file" accept=".pdf,.tex,.zip,.tar.gz,.tgz,.gz" hidden onChange={e => setFile(e.target.files[0])} />
        </div>
        <div className="grid g2">
          <Field label="标题（可选）"><Input value={meta.title || ''} onChange={e => setMeta({ ...meta, title: e.target.value })} /></Field>
          <Field label="作者（可选，逗号分隔）"><Input value={meta.authors || ''} onChange={e => setMeta({ ...meta, authors: e.target.value })} /></Field>
          <Field label="DOI（可选）"><Input value={meta.doi || ''} onChange={e => setMeta({ ...meta, doi: e.target.value })} /></Field>
          <Field label="年份（可选）"><Input value={meta.year || ''} onChange={e => setMeta({ ...meta, year: e.target.value })} /></Field>
        </div>
      </div>}
      {err && <Err msg={err} />}
      <div className="row right"><Btn onClick={close}>取消</Btn><Btn primary disabled={busy} onClick={tab === 'link' ? doLink : doUpload}>{busy ? <Spin>导入中…</Spin> : '导入'}</Btn></div>
    </> : <div>
      <div className="row"><Chip status={res.existing ? 'done' : 'running'} label={res.existing ? '已存在（去重命中）' : '导入成功'} /><b>{res.paper.title}</b></div>
      <div className="small muted mt">{res.paper.authors?.length || 0} 位作者 · {res.paper.year || '—'} · {res.paper.venue || '—'}{res.paper.arxiv_id && ` · arXiv:${res.paper.arxiv_id}`}{res.paper.doi && ` · DOI ${res.paper.doi}`}</div>
      {(res.files || []).length > 0 && <div className="small mt">已获取：{res.files.join('、')}</div>}
      {res.notes?.length > 0 && <div className="small muted mt">{res.notes.join('；')}</div>}
      <div className="row right mt"><Btn ghost onClick={again}>继续导入</Btn><Btn onClick={() => { onClose(); nav('/library/' + res.paper.id); }}>查看论文</Btn><Btn primary onClick={async () => { try { const r = await post(`/api/papers/${res.paper.id}/analyze`, {}); onDone?.(); onClose(); if (r.id && !r.done) nav('/run/' + r.id); else nav('/library/' + res.paper.id); } catch (e) { toast(e.message, 'err'); } }}>立即精读</Btn></div>
    </div>}
  </Modal>;
}
