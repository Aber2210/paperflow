// OpenAlex 客户端：统一鉴权（mailto / api_key）、请求记账、限流退避重试、预算耗尽保护
import { q1, run, J, S, now, getSetting } from '../db.mjs';
import { UA } from '../http.mjs';

export class OaError extends Error { constructor(msg, status) { super(msg); this.status = status || 502; } }
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function bumpStats(cost, ok, extra = {}) {
  const row = q1("SELECT * FROM tracker_sources WHERE id='openalex'");
  const today = now().slice(0, 10);
  const st = row ? J(row.stats, {}) : {};
  if (st.day !== today) { st.day = today; st.requests = 0; st.cost = 0; }
  st.requests = (st.requests || 0) + 1; st.cost = +((st.cost || 0) + (cost || 0)).toFixed(5); st.total = (st.total || 0) + 1;
  // lastError 必须是人可读的错误原因；此前写成 cost（0 或数值）导致界面只显示「0」
  if (!ok) st.lastError = extra.lastError || (cost ? `请求失败（cost ${cost}）` : '请求失败');
  Object.assign(st, extra); st.lastAt = now();
  if (!row) run("INSERT INTO tracker_sources(id,name,kind,status,cursor,stats,last_run) VALUES('openalex','OpenAlex','openalex','idle','{}',?,NULL)", S(st));
  else run("UPDATE tracker_sources SET stats=? WHERE id='openalex'", S(st));
  return st;
}

export async function oaGet(pathAndQuery) {
  const key = getSetting('tracker.openalexKey', ''), mailto = getSetting('tracker.mailto', '');
  const sep = pathAndQuery.includes('?') ? '&' : '?';
  const url = 'https://api.openalex.org' + pathAndQuery + (mailto ? `${sep}mailto=${encodeURIComponent(mailto)}` : '') + (key ? `${(mailto ? '&' : sep)}api_key=${encodeURIComponent(key)}` : '');
  let r = null, body = '';
  for (let i = 0; i < 4; i++) {
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 60000);
    try { r = await fetch(url, { headers: { 'User-Agent': `${UA} (mailto:${mailto || 'none'})` }, signal: ctl.signal }); }
    catch (e) { clearTimeout(t); bumpStats(0, false, { lastError: e.message }); if (i === 3) throw new OaError(`OpenAlex 请求失败：${e.message.slice(0, 160)}`, 502); await sleep(3000 * (i + 1)); continue; }
    clearTimeout(t);
    const h = (k) => r.headers.get(k);
    const extra = { remainingUsd: h('x-ratelimit-remaining-usd'), remaining: h('x-ratelimit-remaining'), limitUsd: h('x-ratelimit-limit-usd') };
    if (r.ok) { const buf = Buffer.from(await r.arrayBuffer()); let data; try { data = JSON.parse(buf.toString('utf8')); } catch { throw new OaError('OpenAlex 返回了非 JSON 内容', 502); }
      if (data.error) { bumpStats(0, false, extra); throw new OaError(`OpenAlex 错误：${data.message || data.error}`, 400); }
      bumpStats(data.meta?.cost_usd || +h('x-ratelimit-cost-usd') || 0, true, extra); return data; }
    body = (await r.text()).slice(0, 300);
    if ([429, 500, 502, 503, 504].includes(r.status) && i < 3) { bumpStats(0, false, extra); const ra = +h('retry-after'); await sleep(Math.max(ra ? ra * 1000 : 0, [4000, 10000, 25000][i])); continue; }
    break;
  }
  bumpStats(0, false, { lastError: `HTTP ${r?.status || '?'}${body ? '：' + body.slice(0, 120) : ''}` });
  if (r?.status === 429 || r?.status === 402) throw new OaError(`OpenAlex 预算/限流耗尽（HTTP ${r?.status}${body ? '：' + body : ''}）。无 API Key 时与同出口 IP 共享 $0.10/日；请在「设置 → 追踪」填写 api_key（可到 openalex.org/settings/api 免费申请）或 mailto 后重试。`, r?.status);
  throw new OaError(`OpenAlex 请求失败：HTTP ${r?.status} ${body}`, r?.status || 502);
}

export function oaStats() { const row = q1("SELECT * FROM tracker_sources WHERE id='openalex'"); return { ...(row || {}), stats: J(row?.stats, {}) }; }

const SELECT = 'id,doi,title,publication_date,type,authorships,primary_location,best_oa_location,open_access,topics,referenced_works,cited_by_count,biblio,abstract_inverted_index';
export { SELECT as OA_SELECT };

export async function* oaWorks(filter, { maxPages = 40, perPage = 200, onPage } = {}) {
  let cursor = '*';
  for (let page = 0; page < maxPages; page++) {
    const d = await oaGet(`/works?filter=${filter}&per_page=${perPage}&cursor=${encodeURIComponent(cursor)}&select=${SELECT}&sort=publication_date:desc`);
    const results = d.results || [];
    yield* results;
    if (onPage) onPage(page + 1, d.meta?.count ?? results.length, results.length);
    cursor = d.meta?.next_cursor;
    if (!cursor || !results.length || results.length < perPage) break;
    await sleep(400);
  }
}
