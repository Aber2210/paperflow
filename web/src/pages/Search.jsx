// 检索问答：本地混合检索（FTS5 + 哈希向量 RRF）与 RAG 问答（回答带引用，可跳转论文）
import React, { useState } from 'react';
import { get, post, qs, fmt } from '../api.js';
import { nav } from '../app.jsx';
import { Card, Btn, Input, Select, Empty, Spin, Err, KV } from '../ui.jsx';

const MODES = [['hybrid', '混合（关键词 + 语义）'], ['fts', '仅关键词（FTS5）'], ['vector', '仅语义向量']];

export default function Search() {
  const [q, setQ] = useState(''); const [mode, setMode] = useState('hybrid');
  const [res, setRes] = useState(null); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const [question, setQuestion] = useState(''); const [ask, setAsk] = useState(null); const [asking, setAsking] = useState(false); const [askErr, setAskErr] = useState('');

  const runSearch = async () => {
    if (!q.trim()) { setErr('请输入检索词'); return; }
    setBusy(true); setErr('');
    try { setRes(await get('/api/search' + qs({ q: q.trim(), mode, limit: 20 }))); }
    catch (e) { setErr(e.message); }
    finally { setBusy(false); }
  };
  const runAsk = async () => {
    if (!question.trim()) { setAskErr('请输入问题'); return; }
    setAsking(true); setAskErr('');
    try { setAsk(await post('/api/rag/ask', { question: question.trim(), topK: 5 })); }
    catch (e) { setAskErr(e.message); }
    finally { setAsking(false); }
  };

  return <div className="grid" style={{ gap: 14 }}>
    <div className="page-h" style={{ marginBottom: 0 }}>
      <div><h1>检索问答</h1><p>本地混合检索（FTS5 关键词 + 本地哈希向量 RRF 融合）与基于库内论文的 RAG 问答（带引用）</p></div>
    </div>
    <Card title="本地混合检索">
      <div className="row">
        <Input value={q} onChange={e => setQ(e.target.value)} onKeyDown={e => e.key === 'Enter' && runSearch()} placeholder="输入关键词或自然语言描述…" style={{ flex: 1, maxWidth: 520 }} />
        <Select value={mode} onChange={e => setMode(e.target.value)}>{MODES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}</Select>
        <Btn primary onClick={runSearch} disabled={busy}>{busy ? <Spin /> : '检索'}</Btn>
      </div>
      {err && <Err msg={err} />}
      {res && <div className="mt">
        <div className="small muted">模式 {res.mode} · 命中 {res.total} 篇{res.total ? '' : '（仅匹配库内论文标题/摘要/要点/标签）'}</div>
        {res.items?.map((h, i) => <div key={h.id} className="paper-row" style={{ cursor: 'pointer' }} onClick={() => nav('/library/' + h.id)}>
          <div style={{ minWidth: 0 }}>
            <div className="paper-t">{i + 1}. {h.title_zh && h.title_zh.length < (h.title || '').length ? h.title_zh : h.title}</div>
            <div className="paper-m">
              <span className="pill">RRF {h.scores?.rrf ?? '—'}</span>
              {h.scores?.fts != null && <span className="pill">FTS #{h.scores.fts + 1}</span>}
              {h.scores?.vector != null && <span className="pill">语义 {h.scores.vector}</span>}
              {h.year && <span>{h.year}</span>}{h.venue && <span>{h.venue}</span>}{h.source && <span>{h.source}</span>}
              {(h.tags || []).slice(0, 4).map(t => <span key={t} className="pill">{t}</span>)}
            </div>
            {h.snippet && <div className="small mt" style={{ color: 'var(--tx2)' }}>{h.snippet}</div>}
          </div>
        </div>)}
        {!res.items?.length && <Empty icon="🔎">没有匹配的论文</Empty>}
      </div>}
    </Card>
    <Card title="RAG 问答（基于库内论文，带引用）">
      <div className="row">
        <Input value={question} onChange={e => setQuestion(e.target.value)} onKeyDown={e => e.key === 'Enter' && runAsk()} placeholder="例如：这批论文里关于注意力机制的主要结论是什么？" style={{ flex: 1, maxWidth: 620 }} />
        <Btn primary onClick={runAsk} disabled={asking}>{asking ? <Spin /> : '提问'}</Btn>
      </div>
      <div className="small muted mt">有可用模型时调用模型基于检索材料作答（计入用量/成本预算）；无模型、失败或预算熔断时自动回落到抽取式回答，两种方式都返回引用列表。</div>
      {askErr && <Err msg={askErr} />}
      {ask && <div className="mt">
        <div className="row small muted"><span className="pill">{ask.mode === 'llm' ? '模型回答' : '抽取式回答'}</span><span>耗时 {fmt.ms(ask.took_ms)}</span><span>引用 {ask.citations?.length || 0} 篇</span>{ask.llm_error && <span title={ask.llm_error}>（模型不可用，已回落）</span>}</div>
        <div className="card mt" style={{ padding: 12, whiteSpace: 'pre-wrap' }}>{ask.answer}</div>
        {ask.citations?.length > 0 && <div className="mt"><b className="small">引用论文</b>{ask.citations.map((c, i) => <div key={c.paper_id} className="paper-row" style={{ cursor: 'pointer' }} onClick={() => nav('/library/' + c.paper_id)}>
          <div style={{ minWidth: 0 }}><div className="paper-t">[{i + 1}] {c.title_zh || c.title || c.paper_id}</div><div className="paper-m">{c.year && <span>{c.year}</span>}{c.venue && <span>{c.venue}</span>}{c.snippet && <span className="muted">{c.snippet.slice(0, 100)}</span>}</div></div>
        </div>)}</div>}
      </div>}
    </Card>
    <Card title="检索与问答说明"><KV items={[['检索源', 'papers_fts（FTS5 unicode61）+ paper_vectors（96 维本地哈希向量，无外部 embedding 依赖）'], ['融合', 'RRF（k=60）；mode=hybrid|fts|vector'], ['向量同步', '论文写入/修改自动入队、后台异步增量嵌入；POST /api/search/reindex 可强制全量重建']]} /></Card>
  </div>;
}
