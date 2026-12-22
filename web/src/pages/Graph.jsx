// 关系图谱：按 MathUniverse 网状图（星图）方式实现——canvas 只画星尘 / 光晕 sprite / 连线，
// 节点是真实 DOM 元素（文本标签结构上必然显示，悬停/点击由 DOM 原生处理）；d3-force 只负责算布局，
// rAF 统一驱动节点位置与画面（轻微漂浮 + 鼠标视差；prefers-reduced-motion 下静止，仅交互重绘）。
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { forceSimulation, forceManyBody, forceLink, forceCenter, forceCollide, forceX, forceY } from 'd3-force';
import { useFetch, useDebounced, qs, FIELDS, labId, labName, labColor } from '../api.js';
import { nav } from '../app.jsx';
import { Card, Chip, Btn, Input, Select, Empty, Spin, Legend, Err } from '../ui.jsx';

const VW = 1100, VH = 700;            // 力导向世界坐标（与原 viewBox 同尺度），渲染时等比适配画布
const ZMIN = 0.4, ZMAX = 4, ZOOM_LABEL = 1.6, NBR_CAP = 48, ANIMATE_MAX = 120;
const KIND = { semantic: ['语义相关', 'var(--info)'], related: ['模型判定相关', 'var(--ok)'], cite: ['引用关系', 'var(--warn)'], tag: ['共享标签', 'var(--violet)'], burst: ['同期交卷', '#f97316'] };
const KIND_C = { manual: '#4f46e5', tracker: '#8b5cf6' };
const EMPTY = [];
const NO_DASH = [], DASH_TAG = [3, 3], DASH_BURST = [7, 4];
const EDGE_BATCH = [['semantic', NO_DASH], ['related', NO_DASH], ['cite', NO_DASH], ['tag', DASH_TAG], ['burst', DASH_BURST]];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
// 节点半径随可见节点数缩放：几十个点时保持原版大小，几百个点时缩小，避免圆点互相盖住
const sizeScaleOf = (count) => clamp(Math.sqrt(90 / Math.max(1, count)), .45, 1);
const RADIUS = (n, d, s) => (4 + (n.importance || 1) * 1.5 + Math.min(5, d || 0)) * (s || 1);
const NODE_COLOR = (n) => (n && n.lab ? labColor(n.lab) : KIND_C[n && n.source] || '#64748b');
const shortTitle = (t) => { t = t || ''; return t.length > 18 ? t.slice(0, 18) + '…' : t; };
const subLabel = (n) => [n.lab ? labName(n.lab) : (n.source === 'tracker' ? '追踪器' : '手动导入'), n.year].filter(Boolean).join(' · ');

const RGB = new Map();
function rgbOf(hex) {
  let c = RGB.get(hex);
  if (!c) {
    let h = String(hex || '').trim(); if (h[0] !== '#') h = '#64748b';
    if (h.length === 4) h = '#' + h[1] + h[1] + h[2] + h[2] + h[3] + h[3];
    const n = parseInt(h.slice(1, 7), 16);
    c = isFinite(n) ? [(n >> 16) & 255, (n >> 8) & 255, n & 255] : [100, 116, 139];
    RGB.set(hex, c);
  }
  return c;
}
const rgba = (hex, a) => { const c = rgbOf(hex); return `rgba(${c[0]},${c[1]},${c[2]},${a})`; };
// 主题色从 CSS 变量读取（明暗主题切换时重读），边色与页面各语义色一致
function readPalette(el) {
  const cs = getComputedStyle(el);
  const v = (k, d) => { const x = cs.getPropertyValue(k).trim(); return /^#[0-9a-fA-F]{6}$/.test(x) ? x : d; };
  return { tx3: v('--tx3', '#8a93a6'), semantic: v('--info', '#0284c7'), related: v('--ok', '#059669'), cite: v('--warn', '#d97706'), tag: v('--violet', '#8b5cf6'), burst: '#f97316' };
}

// 舞台：canvas（星尘/光晕/连线）+ DOM 节点层 + 缩放平移；hover 优先、其次选中作为聚焦节点
const GraphStage = React.memo(function GraphStage({ nodes, edges, shown, vis, deg, sel, onSelect }) {
  const stageRef = useRef(null), canvasRef = useRef(null), layerRef = useRef(null), zoomTxtRef = useRef(null);
  const nodeEls = useRef(new Map());     // id -> .gnode 元素（rAF 只改 transform，不触发 React 重渲染）
  const worldRef = useRef(new Map());    // id -> { x, y } 世界坐标（d3-force tick 写入）
  const hoverRef = useRef(null), mouseRef = useRef({ x: -1, y: -1 });
  const viewRef = useRef({ zoom: 1, panX: 0, panY: 0 });
  const panRef = useRef(null), redrawRef = useRef(null), updateRef = useRef(null);
  const liveRef = useRef({});
  const meta = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  const rScale = sizeScaleOf(nodes.length);
  // 标签优先级：连接数取对数 + 重要性；节点多时只给排名靠前的节点画标签，避免 500+ 标签叠成一团
  const ranked = useMemo(() => {
    const cand = vis.filter(n => (deg[n.id] || 0) > 0 || n.id === sel);
    cand.sort((a, b) => (Math.log2(1 + (deg[b.id] || 0)) * 20 + (b.importance || 1) * 12) - (Math.log2(1 + (deg[a.id] || 0)) * 20 + (a.importance || 1) * 12));
    return cand.map(n => n.id);
  }, [vis, deg, sel]);
  // 基础连线层：边太多时每个节点只画权重最高的 3 条（并集），既保留骨架又避免上万条线每帧重绘；聚焦时仍从全量 shown 里高亮热边
  const baseEdges = useMemo(() => {
    if (shown.length <= 1800) return shown;
    const inc = new Map();
    for (const e of shown) { let la = inc.get(e.a); if (!la) inc.set(e.a, la = []); la.push(e); let lb = inc.get(e.b); if (!lb) inc.set(e.b, lb = []); lb.push(e); }
    const pick = new Set();
    for (const list of inc.values()) { list.sort((x, y) => (y.weight || 0) - (x.weight || 0)); const m = Math.min(3, list.length); for (let i = 0; i < m; i++) pick.add(list[i]); }
    return [...pick];
  }, [shown]);
  const haloTop = useMemo(() => new Set(ranked.slice(0, 80)), [ranked]);
  liveRef.current = { nodes, shown, vis, deg, sel, meta, ranked, rScale, baseEdges, haloTop };

  const syncHud = useCallback(() => { const t = zoomTxtRef.current; if (t) t.textContent = Math.round(viewRef.current.zoom * 100) + '%'; }, []);
  // 每个节点 id 的 ref 回调只创建一次，避免每次重渲染 React 先置 null 再绑新元素导致节点位置抖动
  const bindCache = useRef(new Map());
  const bindNode = useCallback((id) => {
    let fn = bindCache.current.get(id);
    if (!fn) {
      fn = (el) => {
        if (el) { nodeEls.current.set(id, el); if (!el.style.transform) el.style.transform = 'translate3d(-9999px,-9999px,0)'; }
        else { nodeEls.current.delete(id); bindCache.current.delete(id); }
      };
      bindCache.current.set(id, fn);
    }
    return fn;
  }, []);

  // rAF 渲染循环：只挂载一次。d3-force 只管布局，节点位移 / 光晕 / 连线 / 星尘全在同一帧里画。
  useEffect(() => {
    const stage = stageRef.current, cv = canvasRef.current, layer = layerRef.current;
    if (!stage || !cv || !layer) return;
    const ctx = cv.getContext('2d');
    let W = 0, H = 0, DPR = 1;
    let palette = readPalette(stage);
    const dust = [], scr = new Map(), nbrs = new Set(), haloCache = new Map();
    let appliedFocus, appliedShown, appliedVis, appliedSel, appliedLabelSig;
    let REDUCED = false, running = false, visible = true, raf = 0;
    // P1 离屏静态层：大图/减弱动效时把星尘 + 光晕 + 基础连线合成到离屏 canvas（仅视图/数据/主题/尺寸变化时重建，
    // 悬停/选中只叠加聚焦光晕与热边 overlay）；并按实测帧耗时 / 性能告警（failIfMajorPerformanceCaveat）自适应降级。
    const statCv = document.createElement('canvas');
    const statCtx = statCv.getContext('2d');
    let statKey = '', statGen = 0, lastEs, lastVs, lastBes, lastMeta, lastRs;
    let perfCaveat = false;
    try { perfCaveat = !document.createElement('canvas').getContext('2d', { failIfMajorPerformanceCaveat: true }); } catch { perfCaveat = false; }
    let degrade = perfCaveat, costEma = 0, redrawRaf = 0;
    const t0 = performance.now();
    const reduceMq = window.matchMedia('(prefers-reduced-motion: reduce)');
    const darkMq = window.matchMedia('(prefers-color-scheme: dark)');
    REDUCED = reduceMq.matches;

    // 光晕 sprite：预渲染 128px 径向渐变，按颜色+强度缓存（同星图 makeHalo）
    function halo(color, a) {
      const key = color + a;
      let s = haloCache.get(key);
      if (!s) {
        s = document.createElement('canvas'); s.width = s.height = 128;
        const c = s.getContext('2d'); const g = c.createRadialGradient(64, 64, 0, 64, 64, 64);
        const [r, gg, b] = rgbOf(color);
        g.addColorStop(0, `rgba(${r},${gg},${b},${a})`); g.addColorStop(.55, `rgba(${r},${gg},${b},${a * .36})`); g.addColorStop(1, `rgba(${r},${gg},${b},0)`);
        c.fillStyle = g; c.beginPath(); c.arc(64, 64, 64, 0, 6.283); c.fill();
        haloCache.set(key, s);
      }
      return s;
    }
    function seedDust() {
      dust.length = 0;
      const n = clamp(Math.round(W * H / 9000), 36, 140);
      for (let i = 0; i < n; i++) dust.push({ x: Math.random(), y: Math.random(), s: Math.random() * 1.3 + .35, p: Math.random() * 6.28, w: .5 + Math.random() });
    }

    // 基础连线（按边类型批量成路径，最多 5 次 stroke）：focusOn 时压暗作为背景，热边另由 strokeHotEdges 画在最上层
    let focusNow = null;
    const hotEdgeOf = (e) => !!focusNow && (e.a === focusNow ? nbrs.has(e.b) : e.b === focusNow && nbrs.has(e.a));
    function strokeBaseEdges(c, bes, screen, focusOn) {
      const ec = bes.length;
      const baseAlpha = ec > 1800 ? .085 : ec > 700 ? .14 : ec > 200 ? .2 : .3;
      const alpha = focusOn ? Math.max(.05, baseAlpha * .32) : baseAlpha;
      const lw = ec > 1200 ? 1 : 1.1;
      for (let b = 0; b < EDGE_BATCH.length; b++) {
        const kind = EDGE_BATCH[b][0]; let started = false;
        for (let i = 0; i < ec; i++) {
          const e = bes[i]; if (e.kind !== kind) continue;
          if (focusOn && hotEdgeOf(e)) continue;
          const p1 = screen.get(e.a), p2 = screen.get(e.b); if (!p1 || !p2) continue;
          if (!started) { c.beginPath(); started = true; }
          c.moveTo(p1[0], p1[1]); c.lineTo(p2[0], p2[1]);
        }
        if (started) { c.setLineDash(EDGE_BATCH[b][1]); c.strokeStyle = rgba(palette[kind] || palette.semantic, alpha); c.lineWidth = lw; c.stroke(); }
      }
      c.setLineDash(NO_DASH);
    }
    // 聚焦热边：两端节点色线性渐变，从全量 shown 里取（不受 baseEdges 抽样影响）
    function strokeHotEdges(c, es, screen, mm) {
      if (!focusNow) return;
      for (let i = 0; i < es.length; i++) {
        const e = es[i]; if (!hotEdgeOf(e)) continue;
        const p1 = screen.get(e.a), p2 = screen.get(e.b); if (!p1 || !p2) continue;
        const w = e.weight || 1;
        const g2 = c.createLinearGradient(p1[0], p1[1], p2[0], p2[1]);
        g2.addColorStop(0, rgba(NODE_COLOR(mm.get(e.a)), .92));
        g2.addColorStop(1, rgba(NODE_COLOR(mm.get(e.b)), .92));
        c.setLineDash(e.kind === 'tag' ? DASH_TAG : e.kind === 'burst' ? DASH_BURST : NO_DASH);
        c.strokeStyle = g2; c.lineWidth = 1.3 + Math.min(1.8, w * .8);
        c.beginPath(); c.moveTo(p1[0], p1[1]); c.lineTo(p2[0], p2[1]); c.stroke();
      }
      c.setLineDash(NO_DASH);
    }

    function drawFrame(now) {
      const live = liveRef.current; const vs = live.vis, es = live.shown, bes = live.baseEdges, dg = live.deg, selId = live.sel, mm = live.meta, ranked = live.ranked, rs = live.rScale, halos = live.haloTop;
      if (!W || !H || !vs) return;
      const fStart = performance.now();
      if (hoverRef.current && !mm.has(hoverRef.current)) hoverRef.current = null;
      const v = viewRef.current, z = v.zoom;
      const base = Math.min(W / VW, H / VH);
      const cx = W / 2 + v.panX, cy = H / 2 + v.panY;
      // 小图持续动画（星尘闪烁 + 漂浮 + 视差）；REDUCED 或大图（节点 > ANIMATE_MAX）按需单帧、位置静止
      const animate = !REDUCED && vs.length <= ANIMATE_MAX;
      const t = animate ? (now - t0) / 1000 : 0;
      const focus = hoverRef.current || selId || null;
      focusNow = focus;
      // 数据/可见集/边集引用变化 → 静态层缓存代数递增（悬停聚焦只走 overlay，不重建静态层）
      if (es !== lastEs || vs !== lastVs || bes !== lastBes || mm !== lastMeta || rs !== lastRs) { lastEs = es; lastVs = vs; lastBes = bes; lastMeta = mm; lastRs = rs; statGen++; }
      // 焦点 / 边集 / 可见集变化：重算邻居，把明暗与选中态写到 DOM 节点上
      if (focus !== appliedFocus || es !== appliedShown || vs !== appliedVis || selId !== appliedSel) {
        appliedFocus = focus; appliedShown = es; appliedVis = vs; appliedSel = selId;
        nbrs.clear();
        if (focus) {
          // 邻接按边权从高到低取前 NBR_CAP 个（超密枢纽节点可能连着几百个节点，全高亮反而看不清）
          const cand = [];
          for (let i = 0; i < es.length; i++) { const e = es[i]; if (e.a === focus) cand.push([e.b, e.weight || 1]); else if (e.b === focus) cand.push([e.a, e.weight || 1]); }
          if (cand.length <= NBR_CAP) for (let i = 0; i < cand.length; i++) nbrs.add(cand[i][0]);
          else { cand.sort((x, y) => y[1] - x[1]); for (let i = 0; i < NBR_CAP; i++) nbrs.add(cand[i][0]); }
        }
        nodeEls.current.forEach((el, id) => {
          const hot = !!focus && (id === focus || nbrs.has(id));
          el.classList.toggle('hot', hot);
          el.classList.toggle('dim', !!focus && !hot);
          el.classList.toggle('sel', id === selId);
        });
      }
      // 1) 节点屏幕坐标 → DOM transform（同星图 pt()：轻微漂浮 + 鼠标视差；静止态不做位移，避免大图每帧重排）
      // 视差随节点密度减弱：节点越小越不该被鼠标移动带偏
      const m = mouseRef.current;
      const par = animate && m.x >= 0 ? Math.min(1, Math.max(.35, rs)) : 0;
      const mx = par ? (m.x / W - .5) * 12 * par : 0, my = par ? (m.y / H - .5) * 8 * par : 0;
      scr.clear();
      for (let i = 0; i < vs.length; i++) {
        const n = vs[i]; const wp = worldRef.current.get(n.id); if (!wp) continue;
        let x = (wp.x - VW / 2) * base * z + cx;
        let y = (wp.y - VH / 2) * base * z + cy;
        if (animate) {
          x += Math.sin((wp.y / VH) * 20 + t * .15) * 3 + mx;
          y += Math.sin(t * .6) * 4 * Math.sin((wp.x / VW) * 17) + my;
        }
        if (!isFinite(x)) x = cx; if (!isFinite(y)) y = cy;
        scr.set(n.id, [x, y]);
        const el = nodeEls.current.get(n.id);
        if (el) el.style.transform = 'translate3d(' + x.toFixed(1) + 'px,' + y.toFixed(1) + 'px,0)';
      }

      // 1b) 标签取舍：小图全部显示；大图只显示排名靠前的节点（放大后按视口内排名取），聚焦节点及其邻居始终显示
      const zoomed = z >= ZOOM_LABEL;
      const showLbl = new Set();
      if (vs.length <= 30) {
        for (let i = 0; i < ranked.length; i++) showLbl.add(ranked[i]);
      } else {
        const quota = zoomed ? 48 : (z < 1.15 ? 10 : 18);
        let k = 0;
        for (let i = 0; i < ranked.length && k < quota; i++) {
          const id = ranked[i];
          if (zoomed) { const p = scr.get(id); if (!p || p[0] < -40 || p[0] > W + 40 || p[1] < -20 || p[1] > H + 40) continue; }
          showLbl.add(id); k++;
        }
      }
      if (focus) {
        showLbl.add(focus);
        let nk = 0;
        for (let i = 0; i < ranked.length && nk < 10; i++) if (nbrs.has(ranked[i])) { showLbl.add(ranked[i]); nk++; }
      }
      let sig = '';
      showLbl.forEach(id => { sig += id + ','; });
      if (sig !== appliedLabelSig) {
        appliedLabelSig = sig;
        nodeEls.current.forEach((el, id) => el.classList.toggle('lbl', showLbl.has(id)));
      }

      // 2) canvas：星尘 → 节点光晕 → 连线（普通边按类型批量成路径；聚焦边单独画渐变，压在最上层）
      const haloAll = vs.length <= ANIMATE_MAX;
      const staticBase = (c, focusDim) => {
        if (!degrade) {
          c.setTransform(DPR, 0, 0, DPR, 0, 0);
          for (let i = 0; i < dust.length; i++) {
            const d = dust[i];
            const a = animate ? .07 + .16 * Math.abs(Math.sin(t * .7 * d.w + d.p)) : .14;
            c.fillStyle = rgba(palette.tx3, a);
            c.beginPath(); c.arc(d.x * W, d.y * H, d.s, 0, 6.283); c.fill();
          }
          for (let i = 0; i < vs.length; i++) {
            const n = vs[i]; const p = scr.get(n.id); if (!p) continue;
            const r = RADIUS(n, dg[n.id] || 0, rs);
            const isFocus = n.id === focus, hot = isFocus || (!!focus && nbrs.has(n.id));
            // 大图只给聚焦 / 邻居 / 排名靠前的节点画光晕，避免几百个 sprite 叠着拖慢绘制
            if (!haloAll && !hot && !halos.has(n.id)) continue;
            const R = r * (isFocus ? 4.6 : hot ? 3.5 : 2.9);
            c.drawImage(halo(NODE_COLOR(n), isFocus ? .46 : hot ? .28 : .16), p[0] - R, p[1] - R, R * 2, R * 2);
          }
        }
        c.lineCap = 'round';
        strokeBaseEdges(c, bes, scr, focusDim);
      };
      if (animate) {
        // 小图：持续动画（星尘闪烁 + 漂浮 + 视差），直接全量绘制
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        ctx.clearRect(0, 0, W, H);
        staticBase(ctx, !!focus);
        strokeHotEdges(ctx, es, scr, mm);
      } else {
        // 大图 / 减弱动效：基础层走离屏缓存（尺寸/视图/数据/主题不变时直接 drawImage），聚焦光晕与热边走 overlay
        const key = statGen + '|' + W + '|' + H + '|' + DPR + '|' + z.toFixed(4) + '|' + cx.toFixed(1) + '|' + cy.toFixed(1) + '|' + palette.tx3 + palette.semantic + palette.related + palette.cite + palette.tag + palette.burst;
        if (key !== statKey) {
          statKey = key;
          const cw = Math.round(W * DPR), ch = Math.round(H * DPR);
          if (statCv.width !== cw || statCv.height !== ch) { statCv.width = cw; statCv.height = ch; }
          statCtx.setTransform(1, 0, 0, 1, 0, 0);
          statCtx.clearRect(0, 0, cw, ch);
          staticBase(statCtx, false);
        }
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, cv.width, cv.height);
        ctx.globalAlpha = focus ? .35 : 1;
        ctx.drawImage(statCv, 0, 0);
        ctx.globalAlpha = 1;
        ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
        if (focus) {
          // 聚焦 overlay：只画聚焦节点与其邻居的光晕 + 热边（热边从全量 shown 里取）
          for (let i = 0; i < vs.length; i++) {
            const n = vs[i]; if (n.id !== focus && !nbrs.has(n.id)) continue;
            const p = scr.get(n.id); if (!p) continue;
            const r = RADIUS(n, dg[n.id] || 0, rs);
            const R = r * (n.id === focus ? 4.6 : 3.5);
            ctx.drawImage(halo(NODE_COLOR(n), n.id === focus ? .46 : .28), p[0] - R, p[1] - R, R * 2, R * 2);
          }
          ctx.lineCap = 'round';
          strokeHotEdges(ctx, es, scr, mm);
        }
      }
      // 自适应降级：实测帧耗时滑动平均超过 28ms 时（非性能告警环境）跳过光晕与星尘
      const cost = performance.now() - fStart;
      costEma = costEma ? costEma * .8 + cost * .2 : cost;
      if (!perfCaveat) degrade = costEma > 28;
    }

    function shouldAnimate() { const vs = liveRef.current.vis; return !REDUCED && visible && !!vs && vs.length <= ANIMATE_MAX; }
    function frame(now) {
      if (!cv.isConnected || !visible || REDUCED || !shouldAnimate()) { running = false; return; }
      drawFrame(now);
      raf = requestAnimationFrame(frame);
    }
    function start() { if (running || !shouldAnimate() || !W || !H) return; running = true; raf = requestAnimationFrame(frame); }
    function stop() { running = false; cancelAnimationFrame(raf); }
    // 调度：小图持续 rAF（星尘闪烁 + 漂浮 + 视差）；REDUCED 或大图（>ANIMATE_MAX 节点）按需单帧重绘
    function update() {
      if (!W || !H) return;
      if (!visible) { stop(); return; }
      if (shouldAnimate()) { start(); return; }
      stop(); drawFrame(performance.now());
    }
    // 交互/布局变化时补画：只在当前没有持续循环时补一帧；用 rAF 合并同一帧内的多次请求（拖拽/悬停连发）
    redrawRef.current = () => {
      if (running || !visible || redrawRaf) return;
      redrawRaf = requestAnimationFrame(() => { redrawRaf = 0; if (!running && visible) drawFrame(performance.now()); });
    };
    updateRef.current = update;

    function resize() {
      if (!stage.isConnected) return;
      DPR = Math.min(window.devicePixelRatio || 1, 2);
      const w = stage.clientWidth, h = stage.clientHeight;
      if (!w || !h) return;
      if (w !== W || h !== H) { W = w; H = h; seedDust(); }
      const cw = Math.round(W * DPR), ch = Math.round(H * DPR);
      if (cv.width !== cw || cv.height !== ch) { cv.width = cw; cv.height = ch; }
      palette = readPalette(stage);
      update();
    }
    resize();
    let ro = null, io = null;
    if (window.ResizeObserver) { ro = new ResizeObserver(resize); ro.observe(stage); }
    window.addEventListener('resize', resize);
    if (window.IntersectionObserver) {
      io = new IntersectionObserver(en => { visible = !!(en && en[0] && en[0].isIntersecting); update(); }, { threshold: .01 });
      io.observe(stage);
    }
    const onReduce = () => { const next = reduceMq.matches; if (next === REDUCED) return; REDUCED = next; update(); };
    const onTheme = () => { palette = readPalette(stage); if (!running && visible) drawFrame(performance.now()); };
    reduceMq.addEventListener?.('change', onReduce);
    darkMq.addEventListener?.('change', onTheme);
    return () => {
      stop(); cancelAnimationFrame(raf); cancelAnimationFrame(redrawRaf); redrawRef.current = null; updateRef.current = null;
      ro?.disconnect(); io?.disconnect();
      window.removeEventListener('resize', resize);
      reduceMq.removeEventListener?.('change', onReduce);
      darkMq.removeEventListener?.('change', onTheme);
    };
  }, []);

  // 每次 React 渲染后同步一次调度：数据/可见集变化时，小图恢复持续动画，大图补画一帧静帧
  useEffect(() => { updateRef.current?.(); });

  // 力导向布局：只把有连接的「核心」节点交给 d3-force（无连接的论文不参与斥力，避免把星系推到画布边缘），
  // 孤立节点按向日葵螺旋确定性铺开，显示孤立节点时位置稳定；边很多时每个节点只取权重最高的 4 条参与布局，
  // 否则上万条边会把所有节点拉成一团毛线球（绘制层另按权重抽取，见 baseEdges）。
  // R2 性能：停掉 d3 自带计时器（原先每 tick 同步全量 drawFrame，600 节点 66 次 × 50–80ms 长任务），
  // 改为显式预热（只算不画，收敛后只补画一帧）；初值用确定性种子，坐标按数据签名缓存到 sessionStorage（二次打开 0 tick）。
  useEffect(() => {
    const wp = new Map(); worldRef.current = wp;
    const degAll = {};
    for (const e of edges) { degAll[e.a] = (degAll[e.a] || 0) + 1; degAll[e.b] = (degAll[e.b] || 0) + 1; }
    const core = nodes.filter(n => degAll[n.id]);
    const loose = nodes.filter(n => !degAll[n.id]);
    loose.forEach((n, i) => {
      const a = i * 2.399963229728653;
      const rr = Math.sqrt((i + .5) / Math.max(1, loose.length)) * .47;
      wp.set(n.id, { x: VW / 2 + Math.cos(a) * rr * VW * .92, y: VH / 2 + Math.sin(a) * rr * VH * .92 });
    });
    if (!core.length) { redrawRef.current?.(); return; }
    const rs = sizeScaleOf(nodes.length);
    let simEdges = edges;
    if (edges.length > 800) {
      const inc = new Map();
      for (const e of edges) { if (!inc.has(e.a)) inc.set(e.a, []); if (!inc.has(e.b)) inc.set(e.b, []); inc.get(e.a).push(e); inc.get(e.b).push(e); }
      const pick = new Set();
      for (const list of inc.values()) { list.sort((a, b) => (b.weight || 0) - (a.weight || 0)); const m = Math.min(4, list.length); for (let i = 0; i < m; i++) pick.add(list[i]); }
      simEdges = [...pick];
    }
    const dense = nodes.length > 150;
    // 坐标缓存：签名由核心节点 id 顺序与参与布局的边数决定；命中且坐标完整时跳过力导向（0 tick）
    const cacheKey = (() => {
      let h = 2166136261;
      const mix = (s) => { for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } };
      mix(nodes.length + ':' + simEdges.length + ':' + (dense ? 1 : 0));
      for (let i = 0; i < core.length; i++) { mix(core[i].id); mix('|'); }
      return 'pf.graph.layout.' + (h >>> 0).toString(36) + '.' + core.length;
    })();
    let cached = null;
    try {
      const raw = sessionStorage.getItem(cacheKey);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length === core.length * 2) {
          cached = [];
          for (let i = 0; i < core.length; i++) {
            const x = +arr[i * 2], y = +arr[i * 2 + 1];
            if (!isFinite(x) || !isFinite(y)) { cached = null; break; }
            cached.push([clamp(x, 24, VW - 24), clamp(y, 24, VH - 24)]);
          }
        }
      }
    } catch { cached = null; }
    if (cached) {
      for (let i = 0; i < core.length; i++) wp.set(core[i].id, { x: cached[i][0], y: cached[i][1] });
      redrawRef.current?.();
      return;
    }
    // 确定性初始位置：按 id 哈希 + 向日葵螺旋，同筛选条件重复打开布局一致
    const seedOf = (id) => { let h = 2166136261; const s = String(id); for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; };
    const ns = core.map((n, i) => {
      const a = i * 2.399963229728653 + seedOf(n.id) * 6.283185307179586;
      const rr = Math.sqrt((i + .5) / core.length) * .44;
      return { id: n.id, importance: n.importance, x: VW / 2 + Math.cos(a) * rr * VW * .92, y: VH / 2 + Math.sin(a) * rr * VH * .92, vx: 0, vy: 0 };
    });
    const by = new Map(ns.map(n => [n.id, n]));
    ns.forEach(n => wp.set(n.id, { x: n.x, y: n.y }));
    const ls = simEdges.map((e, i) => ({ id: i, source: by.get(e.a), target: by.get(e.b), value: e.weight || 1 })).filter(l => l.source && l.target);
    // 斥力随节点数增大反而要减小：几百个点各自 -260 会把所有人挤到画布边界排成一条线
    const charge = -clamp(110 * Math.sqrt(90 / Math.max(30, nodes.length)), 50, 150);
    const sim = forceSimulation(ns)
      .alphaDecay(dense ? .1 : .0228)
      .force('charge', forceManyBody().strength(charge).theta(.9))
      .force('link', forceLink(ls).id(d => d.id).distance(d => 50 + 36 * (1 - Math.min(1, d.value))).strength(d => .08 + .34 * Math.min(1, d.value)))
      .force('center', forceCenter(VW / 2, VH / 2))
      .force('collide', forceCollide().radius(d => RADIUS(d, degAll[d.id], rs) + 6).iterations(dense ? 1 : 2))
      .force('x', forceX(VW / 2).strength(.035))
      .force('y', forceY(VH / 2).strength(.05));
    // 停掉 d3 内部计时器，显式预热（只算不画）：密集图 48 tick（alphaDecay .1 收敛），稀疏图 120 tick
    sim.stop();
    const warmTicks = dense ? 48 : 120;
    for (let i = 0; i < warmTicks; i++) sim.tick();
    const pts = [];
    for (let i = 0; i < ns.length; i++) {
      const n = ns[i];
      n.x = clamp(n.x, 24, VW - 24); n.y = clamp(n.y, 24, VH - 24);
      wp.set(n.id, { x: n.x, y: n.y });
      pts.push(+n.x.toFixed(1), +n.y.toFixed(1));
    }
    try { sessionStorage.setItem(cacheKey, JSON.stringify(pts)); } catch { /* 隐私模式或配额满时忽略缓存 */ }
    redrawRef.current?.();
    return () => sim.stop();
  }, [nodes, edges]);

  // 滚轮缩放（以指针为中心）与背景拖拽平移：非 passive 监听，避免缩放时页面跟着滚动
  const zoomAt = useCallback((clientX, clientY, factor) => {
    const stage = stageRef.current; if (!stage) return;
    const rc = stage.getBoundingClientRect(); const v = viewRef.current;
    const nz = clamp(v.zoom * factor, ZMIN, ZMAX);
    if (Math.abs(nz - v.zoom) < 1e-4) return;
    const mx = clientX - rc.left - rc.width / 2, my = clientY - rc.top - rc.height / 2;
    const k = nz / v.zoom;
    v.panX = mx - (mx - v.panX) * k;
    v.panY = my - (my - v.panY) * k;
    v.zoom = nz;
    syncHud(); redrawRef.current?.();
  }, [syncHud]);
  useEffect(() => {
    const el = stageRef.current; if (!el) return;
    const onWheel = (e) => { e.preventDefault(); const dy = clamp(e.deltaY, -240, 240); if (dy) zoomAt(e.clientX, e.clientY, Math.exp(-dy * .0016)); };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [zoomAt]);

  const zoomStep = (factor) => { const el = stageRef.current; if (!el) return; const rc = el.getBoundingClientRect(); zoomAt(rc.left + rc.width / 2, rc.top + rc.height / 2, factor); };
  const resetView = () => { const v = viewRef.current; v.zoom = 1; v.panX = 0; v.panY = 0; syncHud(); redrawRef.current?.(); };

  const onPointerDown = (e) => {
    if (e.button !== 0) return;
    const t = e.target;
    if (t && t.closest && t.closest('.gnode, .gctl')) return;
    const stage = stageRef.current; if (!stage) return;
    panRef.current = { id: e.pointerId, sx: e.clientX, sy: e.clientY, px: viewRef.current.panX, py: viewRef.current.panY, moved: false };
    try { stage.setPointerCapture(e.pointerId); } catch {}
    stage.classList.add('drag');
  };
  const onPointerMove = (e) => {
    const p = panRef.current; if (!p || p.id !== e.pointerId) return;
    const dx = e.clientX - p.sx, dy = e.clientY - p.sy;
    if (!p.moved && Math.hypot(dx, dy) > 4) p.moved = true;
    if (!p.moved) return;
    viewRef.current.panX = p.px + dx; viewRef.current.panY = p.py + dy;
    redrawRef.current?.();
  };
  const endPan = (e) => {
    const p = panRef.current; if (!p || p.id !== e.pointerId) return;
    panRef.current = null;
    const stage = stageRef.current;
    try { stage && stage.releasePointerCapture(e.pointerId); } catch {}
    stage && stage.classList.remove('drag');
    if (!p.moved && e.type === 'pointerup') onSelect(null);
  };

  const emptyText = !nodes.length ? '库内暂无论文，或未产生关系边' : !vis.length ? '当前筛选或边类型下没有可显示的节点' : null;
  return (
    <div className="gstage" ref={stageRef}
      onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={endPan} onPointerCancel={endPan}
      onMouseMove={e => { const rc = e.currentTarget.getBoundingClientRect(); mouseRef.current = { x: e.clientX - rc.left, y: e.clientY - rc.top }; }}
      onMouseLeave={() => { mouseRef.current = { x: -1, y: -1 }; if (hoverRef.current) { hoverRef.current = null; redrawRef.current?.(); } }}>
      <canvas className="gcanvas" ref={canvasRef} />
      <div className="glabels" ref={layerRef}>
        {vis.map(n => {
          const r = RADIUS(n, deg[n.id] || 0, rScale);
          return (
            <div key={n.id} ref={bindNode(n.id)} className="gnode"
              style={{ '--nc': NODE_COLOR(n), '--no': Math.round(r + 10) + 'px', '--no2': Math.round(r + 26) + 'px' }}
              title={n.title}
              onMouseEnter={() => { hoverRef.current = n.id; redrawRef.current?.(); }}
              onMouseLeave={() => { if (hoverRef.current === n.id) { hoverRef.current = null; redrawRef.current?.(); } }}
              onClick={() => onSelect(n.id)}
              onDoubleClick={() => nav('/library/' + n.id)}>
              <span className="gdot" style={{ width: Math.round(r * 2) + 'px', height: Math.round(r * 2) + 'px' }} />
              <span className="gname">{shortTitle(n.title)}</span>
              <span className="gen">{subLabel(n)}</span>
            </div>
          );
        })}
      </div>
      {emptyText && <div className="gempty"><Empty icon="🕸️">{emptyText}</Empty></div>}
      <div className="gctl">
        <button type="button" onClick={() => zoomStep(0.8)} title="缩小" aria-label="缩小">−</button>
        <span className="gzoom" ref={zoomTxtRef} title="当前缩放">100%</span>
        <button type="button" onClick={() => zoomStep(1.25)} title="放大" aria-label="放大">＋</button>
        <button type="button" onClick={resetView} title="重置缩放与平移">重置</button>
      </div>
      <div className="ghint">悬停高亮 · 点击查看关系 · 双击进入论文 · 滚轮缩放 · 拖拽平移{baseEdges.length < shown.length ? ` · 边较多，仅绘制各节点权重最高的连线（${baseEdges.length}/${shown.length}）` : ''}</div>
    </div>
  );
});

export default function Graph() {
  const [f, setF] = useState({ source: '', lab: '', field: '', q: '' }); const [sel, setSel] = useState(null); const [kinds, setKinds] = useState({ semantic: 1, related: 1, cite: 1, tag: 1, burst: 1 });
  // topk=4：后端每节点每类只回权重最高的 4 条边（响应 ~1.1MB → ~250KB），edgesTotal 是全量边数
  // 搜索框输入防抖 300ms 再发请求
  const qDeb = useDebounced(f.q, 300);
  const kq = qs({ ...f, q: qDeb, limit: 600, topk: 4 });
  const g = useFetch('/api/graph' + kq, [kq]);
  const data = g.data;
  const nodes = data?.nodes || EMPTY, edges = data?.edges || EMPTY;
  const edgesTotal = data?.edgesTotal ?? edges.length;
  const shown = useMemo(() => edges.filter(e => kinds[e.kind]), [edges, kinds]);
  const deg = useMemo(() => { const d = {}; for (const e of shown) { d[e.a] = (d[e.a] || 0) + 1; d[e.b] = (d[e.b] || 0) + 1; } return d; }, [shown]);
  const selN = useMemo(() => sel ? nodes.find(n => n.id === sel) || null : null, [nodes, sel]);
  // 孤立节点（当前边类型下无任何连接）默认不画；可一键显示，避免几百个点叠在一起
  const [hideIso, setHideIso] = useState(true);
  const linked = useMemo(() => nodes.filter(n => deg[n.id] || (selN && selN.id === n.id)), [nodes, deg, selN]);
  const vis = useMemo(() => hideIso ? linked : nodes, [hideIso, linked, nodes]);
  const isoCount = useMemo(() => { let c = 0; for (const n of nodes) if (!deg[n.id]) c++; return c; }, [nodes, deg]);
  const nb = useMemo(() => selN ? [...new Set(shown.filter(e => e.a === selN.id || e.b === selN.id).map(e => e.a === selN.id ? e.b : e.a))] : [], [selN, shown]);
  const bySource = useMemo(() => ['manual', 'tracker'].map(s => [s === 'manual' ? '手动导入' : '追踪器', nodes.filter(n => n.source === s).length]), [nodes]);
  // 实验室先归一再聚合：数据库存的是 id（openai / anthropic / google），历史值里可能混有展示名或大小写变体，
  // 直接对原始值做 Set 去重会把同一个实验室裂成多个下拉项 / 图例项，配色也会全部落到同一个兜底色。
  const labList = useMemo(() => {
    const m = new Map();
    for (const n of nodes) { const id = labId(n.lab); if (id) m.set(id, (m.get(id) || 0) + 1); }
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [nodes]);
  const labCount = nodes.length - labList.reduce((s, [, n]) => s + n, 0);
  // 首次加载/请求失败时给出明确占位与重试（此前直接渲染空画布，看起来像“图谱为空”）
  if (!g.data) return <Card>{g.error ? <><Err msg={'图谱数据加载失败：' + g.error} /><div className="row mt"><Btn sm onClick={() => g.refresh()}>重试</Btn></div></> : <div className="empty"><Spin>加载图谱数据…</Spin></div>}</Card>;
  return <div className="grid" style={{ gridTemplateColumns: 'minmax(0, 1fr) 300px', alignItems: 'start' }}>
    <div style={{ minWidth: 0 }}>
      <div className="page-h" style={{ marginBottom: 10 }}>
        <div><h1>关系图谱</h1><p>{vis.length} 篇论文 · {shown.length} 条边（语义 / 相关 / 引用 / 共享标签 / 同期交卷）{edgesTotal > edges.length ? ` · 每节点每类保留权重前 4 条（全量 ${edgesTotal} 条）` : ''}{isoCount ? ` · 另有 ${isoCount} 篇暂无连接` : ''} · 滚轮缩放、拖拽平移、悬停聚焦、双击进入论文</p></div>
      </div>
      <div className="row" style={{ marginBottom: 10 }}>
        <Input placeholder="搜索标题…" value={f.q} onChange={e => setF({ ...f, q: e.target.value })} style={{ maxWidth: 240 }} />
        <Select value={f.source} onChange={e => setF({ ...f, source: e.target.value })}><option value="">全部来源</option><option value="manual">手动导入</option><option value="tracker">追踪器</option></Select>
        <Select value={f.lab} onChange={e => setF({ ...f, lab: e.target.value })}><option value="">全部实验室</option>{labList.map(([id, n]) => <option key={id} value={id}>{labName(id)}（{n}）</option>)}</Select>
        <Select value={f.field} onChange={e => setF({ ...f, field: e.target.value })}><option value="">全部领域</option>{Object.entries(FIELDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
        <span className={'pill' + (hideIso ? ' active' : '')} style={{ cursor: 'pointer' }} onClick={() => setHideIso(v => !v)} title="无任何连接的节点默认隐藏，避免重叠">{hideIso ? `已隐藏孤立节点 ${isoCount}` : '显示孤立节点'}</span>
        <div className="row" style={{ marginLeft: 'auto' }}>{Object.entries(KIND).map(([k, [l, c]]) => <span key={k} className={'pill' + (kinds[k] ? ' active' : '')} style={{ cursor: 'pointer', borderColor: c, color: c }} onClick={() => setKinds(s => ({ ...s, [k]: s[k] ? 0 : 1 }))}>{l}</span>)}</div>
      </div>
      <GraphStage nodes={nodes} edges={edges} shown={shown} vis={vis} deg={deg} sel={selN ? selN.id : null} onSelect={setSel} />
      <div className="row mt small muted"><Legend items={bySource} colorOf={k => KIND_C[k]} /><span>· 节点颜色有实验室时为实验室色；大小=重要性+连接数</span></div>
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      {selN ? <Card title={selN.title} extra={<Btn sm ghost onClick={() => nav('/library/' + selN.id)}>打开</Btn>}>
        <div className="paper-m"><Chip status={selN.source === 'tracker' ? 'done' : 'idle'} label={selN.source === 'tracker' ? '追踪' : '手动'} />{selN.lab && <span style={{ color: labColor(selN.lab) }}>{labName(selN.lab)}</span>}{selN.year && <span>{selN.year}</span>}{selN.field && <span>{FIELDS[selN.field] || selN.field}</span>}<span>{'★'.repeat(selN.importance || 1)}</span></div>
        <div className="row mt">{selN.tags.map(t => <span key={t} className="pill">{t}</span>)}</div>
        <div className="small muted mt">{selN.en && selN.en !== selN.title ? selN.en : ''}{selN.arxiv && ` · arXiv:${selN.arxiv}`}</div>
        <div className="small mt"><b>连接（{nb.length}）</b>{nb.length === 0 ? <span className="muted"> 无</span> : null}</div>
        {nb.map(id => { const n = nodes.find(x => x.id === id); if (!n) return null; const es = shown.filter(e => (e.a === selN.id && e.b === id) || (e.a === id && e.b === selN.id)); const kk = KIND[es[0]?.kind] || ['相关', 'var(--tx3)']; return <div key={id} className="paper-t small" style={{ padding: '3px 0' }} onClick={() => setSel(id)}>{n.title} <span className="pill" style={{ borderColor: kk[1], color: kk[1] }}>{kk[0]}</span></div>; })}
      </Card> : <Card title="图谱说明"><div className="small" style={{ color: 'var(--tx2)', lineHeight: 1.7 }}>点击节点查看其关系；双击进入论文页；悬停节点聚焦其相邻节点与连线，拖拽空白处平移、滚轮缩放。<br />边类型：语义相关（全文检索）、模型判定相关（relate 节点）、引用关系（OpenAlex referenced_works ↔ 库内论文）、共享标签（≥1 个共同标签）。</div></Card>}
      <Card title="实验室"><Legend items={labList.map(([id, n]) => [labName(id), n])} colorOf={k => labColor(k)} />{labCount > 0 && <div className="small muted mt">另有 {labCount} 篇未归属实验室，按来源着色。</div>}</Card>
    </div>
  </div>;
}
