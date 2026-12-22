// PDF 阅读器：pdf.js 在浏览器渲染指定页（用于从精读结论跳转到原文证据页）
import React, { useEffect, useRef, useState } from 'react';
import * as pdfjsLib from 'pdfjs-dist';
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { Btn, Input, Spin } from '../../ui.jsx';
pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl;

export default function PdfViewer({ url, page, onInfo, zoom }) {
  const canvasRef = useRef(); const pdfRef = useRef(null); const infoRef = useRef(onInfo); infoRef.current = onInfo;
  const pageRef = useRef(page); pageRef.current = page;
  const [num, setNum] = useState(page || 1); const [total, setTotal] = useState(0); const [busy, setBusy] = useState(false); const [err, setErr] = useState('');
  const [scale, setScale] = useState(zoom || 1.35); const wrapRef = useRef();
  const [docTick, setDocTick] = useState(0);
  // 文档生命周期：url 变化时销毁旧文档并加载新文档（不再沿用旧 pdf 实例 / 不泄漏 worker）
  useEffect(() => {
    let live = true; setTotal(0); setErr(''); setBusy(true);
    const old = pdfRef.current; pdfRef.current = null;
    try { old?.destroy?.(); } catch {}
    setNum(pageRef.current || 1);
    (async () => {
      try {
        const pdf = await pdfjsLib.getDocument({ url }).promise;
        if (!live) { try { pdf.destroy?.(); } catch {} return; }
        pdfRef.current = pdf; setTotal(pdf.numPages);
        infoRef.current?.({ pages: pdf.numPages, outline: await pdf.getOutline?.().catch(() => null) });
        setDocTick(t => t + 1);
      } catch (e) { if (live) { setErr(e.message || String(e)); setBusy(false); } }
    })();
    return () => { live = false; const p = pdfRef.current; pdfRef.current = null; try { p?.destroy?.(); } catch {} };
  }, [url]);
  // 渲染指定页：文档就绪 / 页码 / 缩放变化时重新渲染；清理时取消未完成的渲染任务
  useEffect(() => {
    if (!docTick) return;
    let live = true; let task = null;
    setBusy(true); setErr('');
    (async () => {
      try {
        const pdf = pdfRef.current; if (!pdf || !live) return;
        const p = await pdf.getPage(Math.min(Math.max(1, num), pdf.numPages));
        if (!live) return;
        const vp = p.getViewport({ scale });
        const c = canvasRef.current; if (!c) return;
        const ratio = Math.min(2, window.devicePixelRatio || 1);
        c.width = vp.width * ratio; c.height = vp.height * ratio; c.style.width = vp.width + 'px'; c.style.height = vp.height + 'px';
        const ctx = c.getContext('2d');
        task = p.render({ canvasContext: ctx, viewport: vp, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
        await task.promise;
      } catch (e) { if (live && e?.name !== 'RenderingCancelledException') setErr(e.message || String(e)); }
      finally { if (live) setBusy(false); }
    })();
    return () => { live = false; try { task?.cancel?.(); } catch {} };
  }, [docTick, num, scale]);
  useEffect(() => { if (page) setNum(n => (page !== n ? page : n)); }, [page]);
  return <div>
    <div className="row between" style={{ marginBottom: 8 }}>
      <div className="row"><Btn sm disabled={num <= 1} onClick={() => setNum(n => n - 1)}>‹ 上一页</Btn><span className="row" style={{ gap: 4 }}><Input type="number" min={1} max={total || undefined} value={num} onChange={e => setNum(Math.max(1, +e.target.value || 1))} style={{ width: 64, textAlign: 'center' }} /><span className="muted">/ {total || '?'}</span></span><Btn sm disabled={num >= total} onClick={() => setNum(n => n + 1)}>下一页 ›</Btn></div>
      <div className="row"><Btn sm onClick={() => setScale(s => +(s - .15).toFixed(2))}>－</Btn><span className="muted small">{Math.round(scale * 100)}%</span><Btn sm onClick={() => setScale(s => +(s + .15).toFixed(2))}>＋</Btn></div>
    </div>
    {err && <div className="err">{err}</div>}
    <div ref={wrapRef} style={{ overflow: 'auto', maxHeight: 'calc(100vh - 270px)', background: 'var(--bg2)', borderRadius: 10, padding: 12, display: 'flex', justifyContent: 'center', position: 'relative' }}>
      {busy && <div style={{ position: 'absolute', top: 10, right: 12 }}><Spin /></div>}
      <canvas ref={canvasRef} className="pdf-page" />
    </div>
  </div>;
}
