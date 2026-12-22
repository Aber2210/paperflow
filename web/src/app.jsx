// 全局应用上下文（独立文件，避免页面与入口循环依赖）
import { createContext, useContext, useEffect, useMemo, useState } from 'react';
export const AppCtx = createContext(null);
export const useApp = () => useContext(AppCtx);
export const nav = (p) => { location.hash = '#' + p; };
// 应用内上一页：由 useRoute 的 hashchange 记录（初始直接打开时为 null）。
// navBack 用于「返回」按钮：从流水线 / 仪表盘 / 论文页点进画布后回到进入前的页面；直接打开画布时回 fallback。
let prevHash = null;
export function navBack(fallback = '/') {
  const cur = location.hash; const target = prevHash && prevHash !== cur ? prevHash : fallback;
  prevHash = cur; nav(String(target).replace(/^#/, ''));
}
export function useRoute() {
  const [h, setH] = useState(location.hash);
  useEffect(() => {
    const f = () => setH(cur => { if (location.hash !== cur) prevHash = cur; return location.hash; });
    window.addEventListener('hashchange', f); return () => window.removeEventListener('hashchange', f);
  }, []);
  // 仅 hash 变化时重算路由对象（parts/query 引用稳定，供 useMemo 依赖）
  return useMemo(() => {
    const raw = (h || '#/').slice(1); const [path, q] = raw.split('?'); const parts = path.split('/').filter(Boolean);
    return { path, parts, query: new URLSearchParams(q || ''), base: '/' + (parts[0] || '') };
  }, [h]);
}
